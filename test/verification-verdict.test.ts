import { test } from "node:test";
import assert from "node:assert/strict";
import { buildVerificationVerdict, type VerdictInput } from "../src/agent/verificationVerdict.ts";

const HEAD = "a".repeat(40);
const repoResult = (o: Record<string, unknown> = {}) => ({
  repo: "oms-api",
  passed: true,
  exit_code: 0,
  test_evidence: { executed: 12, skipped: 0, marker: true },
  tested_state: { head: HEAD, fingerprint: "f" },
  weakened: [],
  needs_review: false,
  ...o,
});
const proof = (o: Record<string, unknown> = {}) => ({
  status: "verified",
  reason: "fails before the fix (2 of 2 runs), passes after",
  repo: "oms-api",
  test_id: "oms-api::pkg/TestRace",
  base_sha: "b".repeat(40),
  head_sha: HEAD,
  before: "failed",
  before_repeat: "failed",
  after: "passed",
  ...o,
});
const coding = (o: Record<string, unknown> = {}) => ({
  step: "implement",
  output: {
    // What the implementer says is here on purpose: none of it may count.
    summary: "Fixed the race, all tests pass, verified locally.",
    verification: { passed: true, last: [repoResult()] },
    tested_heads: { "oms-api": HEAD },
    ...o,
  },
});
const review = (o: Record<string, unknown> = {}, independent = true) => ({
  step: "review",
  status: "COMPLETED",
  independent,
  output: { verdict: "PASS", verified_heads: { "oms-api": HEAD }, ...o },
});
/** A feature change: implemented, tested by the platform, reviewed independently. */
const feature = (): VerdictInput => ({
  coding: [coding()],
  tests: [{ step: "test", status: "COMPLETED", output: { passed: true } }],
  reviews: [review()],
  proofOfFix: null,
});
/** A race-condition fix: the same, plus the remediation record and the before/after proof. */
const fix = (): VerdictInput => ({
  ...feature(),
  coding: [coding({ remediation: { kind: "ROOT_CAUSE_FIX" }, regression_proof: proof() })],
});

test("VERIFIED needs platform evidence on the tested commit and an independent PASS on that commit", () => {
  const v = buildVerificationVerdict(feature())!;
  assert.equal(v.verdict, "VERIFIED");
  assert.deepEqual(v.missing, []);
  assert.equal(v.reproduction, "not_applicable", "a feature has no defect to reproduce");
  assert.deepEqual(
    v.evidence.map((e) => [e.source, e.kind, e.commit, e.exit_code]),
    [
      ["platform", "test_run", HEAD, 0],
      ["platform", "test_step", null, null],
      ["independent_reviewer", "review", HEAD, null],
    ],
  );
  assert.equal(buildVerificationVerdict({ ...feature(), coding: [] }), null, "no code changed");
});

test("the implementer's own statement verifies nothing: without measured evidence the verdict is INCONCLUSIVE", () => {
  const claimOnly: VerdictInput = {
    coding: [
      { step: "implement", output: { summary: "All tests pass, verified.", tests_passed: true } },
    ],
    tests: [],
    reviews: [],
    proofOfFix: null,
  };
  const v = buildVerificationVerdict(claimOnly)!;
  assert.equal(v.verdict, "INCONCLUSIVE");
  assert.deepEqual(v.evidence, []);
  assert.ok(v.missing.includes("implement: no platform verification result"));
  assert.ok(v.missing.includes("no independent review"));
});

test("a pass without exit code, executed tests or source revision is not evidence", () => {
  for (const [patch, expected] of [
    [{ exit_code: null }, /no recorded exit code/],
    [{ test_evidence: { executed: null, skipped: 0, marker: false } }, /no test provably executed/],
    [{ test_evidence: { executed: 0, skipped: 3, marker: true } }, /no test provably executed/],
  ] as const) {
    const input = feature();
    input.coding = [coding({ verification: { passed: true, last: [repoResult(patch)] } })];
    const v = buildVerificationVerdict(input)!;
    assert.notEqual(v.verdict, "VERIFIED");
    assert.ok(
      v.missing.some((m) => expected.test(m)),
      JSON.stringify(v.missing),
    );
    assert.ok(!v.evidence.some((e) => e.kind === "test_run"));
  }
  const noRevision = feature();
  noRevision.coding = [
    coding({
      verification: { passed: true, last: [repoResult({ tested_state: undefined })] },
      tested_heads: {},
    }),
  ];
  noRevision.reviews = [review({ verified_heads: {} })];
  const v = buildVerificationVerdict(noRevision)!;
  assert.ok(v.missing.some((m) => /source revision was not recorded/.test(m)));
  assert.ok(v.missing.some((m) => /did not record the commit it judged/.test(m)));
  assert.equal(v.verdict, "INCONCLUSIVE");
});

test("a defect fix needs the defect reproduced before the fix; a test that passes afterwards is not enough", () => {
  assert.equal(buildVerificationVerdict(fix())!.verdict, "VERIFIED");
  assert.equal(buildVerificationVerdict(fix())!.reproduction, "verified");

  // Everything passes after the fix, but nothing was measured before it.
  const noReproduction = fix();
  noReproduction.coding = [coding({ remediation: { kind: "ROOT_CAUSE_FIX" } })];
  const partial = buildVerificationVerdict(noReproduction)!;
  assert.equal(partial.verdict, "PARTIAL");
  assert.equal(partial.reproduction, "missing");
  assert.ok(partial.missing.some((m) => /no pre-fix reproduction/.test(m)));

  // The test already passed without the fix: the proof is invalid, and so is the fix's verification.
  const invalid = fix();
  invalid.coding = [
    coding({
      remediation: { kind: "ROOT_CAUSE_FIX" },
      regression_proof: proof({
        status: "invalid",
        reason: "the test already passes without the fix",
      }),
    }),
  ];
  const failed = buildVerificationVerdict(invalid)!;
  assert.equal(failed.verdict, "FAILED");
  assert.match(failed.reasons.join(" "), /reproduction invalid/);

  // Measured on another commit than the one that was tested.
  const stale = fix();
  stale.coding = [
    coding({
      remediation: { kind: "ROOT_CAUSE_FIX" },
      regression_proof: proof({ head_sha: "c".repeat(40) }),
    }),
  ];
  assert.equal(buildVerificationVerdict(stale)!.verdict, "PARTIAL");
  assert.equal(buildVerificationVerdict(stale)!.reproduction, "unmeasured");
});

test("nobody verifies their own work: a non-independent review, or one of another commit, does not count", () => {
  const self = feature();
  self.reviews = [review({}, false)];
  const v = buildVerificationVerdict(self)!;
  assert.equal(v.verdict, "PARTIAL");
  assert.ok(v.missing.some((m) => /implementer cannot approve its own work/.test(m)));
  assert.ok(!v.evidence.some((e) => e.kind === "review"));

  const otherCommit = feature();
  otherCommit.reviews = [review({ verified_heads: { "oms-api": "d".repeat(40) } })];
  assert.ok(
    buildVerificationVerdict(otherCommit)!.missing.some((m) => /judged another commit/.test(m)),
  );
});

test("FAILED is never softened: failing or weakened tests, a failed test step, a reviewer FAIL", () => {
  const cases: Array<[string, (i: VerdictInput) => void, RegExp]> = [
    [
      "verification failed",
      (i) =>
        (i.coding = [
          coding({
            verification: { passed: false, last: [repoResult({ passed: false, exit_code: 1 })] },
          }),
        ]),
      /platform verification failed/,
    ],
    [
      "weakened",
      (i) =>
        (i.coding = [
          coding({
            verification: {
              passed: true,
              last: [repoResult({ weakened: ["t.Skip added in race_test.go"] })],
            },
          }),
        ]),
      /tests weakened/,
    ],
    [
      "test step",
      (i) => (i.tests = [{ step: "test", status: "FAILED", output: { passed: false } }]),
      /test step failed/,
    ],
    ["review", (i) => (i.reviews = [review({ verdict: "FAIL" })]), /independent review FAIL/],
  ];
  for (const [name, mutate, reason] of cases) {
    const input = feature();
    mutate(input);
    const v = buildVerificationVerdict(input)!;
    assert.equal(v.verdict, "FAILED", name);
    assert.match(v.reasons.join(" "), reason);
  }
  // A skipped test step or a human-accepted failure keeps the change below VERIFIED without calling it failed.
  const skipped = feature();
  skipped.tests = [{ step: "test", status: "SKIPPED", output: { skipped: true } }];
  assert.equal(buildVerificationVerdict(skipped)!.verdict, "PARTIAL");
});

test("where a Proof-of-Fix exists, the stricter verdict applies", () => {
  assert.equal(buildVerificationVerdict({ ...fix(), proofOfFix: "PARTIAL" })!.verdict, "PARTIAL");
  assert.equal(buildVerificationVerdict({ ...fix(), proofOfFix: "FAILED" })!.verdict, "FAILED");
  assert.equal(buildVerificationVerdict({ ...fix(), proofOfFix: "VERIFIED" })!.verdict, "VERIFIED");
  const weak = fix();
  weak.reviews = [];
  assert.equal(
    buildVerificationVerdict({ ...weak, proofOfFix: "VERIFIED" })!.verdict,
    "PARTIAL",
    "a VERIFIED proof does not lift a change whose own evidence is incomplete",
  );
});
