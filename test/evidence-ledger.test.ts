import { test } from "node:test";
import assert from "node:assert/strict";
import {
  bugFindingEntry,
  codeFindingEntry,
  deriveStatus,
  type BugFindingRow,
  type CodeFindingRow,
} from "../src/evidence/ledger.ts";

const code = (o: Partial<CodeFindingRow> = {}): CodeFindingRow => ({
  id: 1,
  title: "N+1 query in OMS order listing",
  kind: "performance",
  repo: "oms-api",
  file: "app/usecases/orders.go",
  line: 120,
  code_evidence: { status: "verified", calls: [11, 12] },
  commit: "a".repeat(40),
  last_scan_run_id: 7,
  last_seen_at: "2026-11-20T10:00:00Z",
  agent_provider: "claude",
  agent_model: "opus",
  attempt_id: 70,
  tools: [{ tool: "platform.search_code", calls: 2 }],
  proof_verdict: null,
  proof_run_id: null,
  proof_reproduction: null,
  ...o,
});
const bug = (o: Partial<BugFindingRow> = {}): BugFindingRow => ({
  id: 2,
  title: "Race on the stock counter",
  category: "concurrency",
  repository: "oms-api",
  commit: "b".repeat(40),
  file_path: "app/stock/counter.go",
  line_start: 40,
  line_end: 58,
  file_blob: "blob",
  bug_verification_status: "CONFIRMED",
  basis:
    "independent verifier CONFIRMED and the platform's isolated reproduction test failed as claimed",
  confidence: 0.9,
  reproduction_outcome: "reproduced",
  run_id: 9,
  created_at: "2026-11-21T10:00:00Z",
  agent_provider: "claude",
  agent_model: "opus",
  hunter_attempt_id: 90,
  verifier_provider: "codex",
  verifier_model: "gpt",
  verification_attempt_id: 91,
  tools: [],
  ...o,
});
const results = (e: { checks: Array<{ name: string; result: string }> }) =>
  Object.fromEntries(e.checks.map((c) => [c.name, c.result]));

test("a convincing report is only OBSERVED: what nobody checked is listed as not checked, never as passed", () => {
  const e = codeFindingEntry(code(), []);
  assert.equal(e.status, "observed");
  assert.deepEqual(results(e), {
    source_revision: "passed",
    location: "passed",
    reproduction: "not_checked",
    independent_verification: "not_checked",
    confirmation: "not_checked",
  });
  assert.deepEqual(e.not_checked, ["reproduction", "independent_verification", "confirmation"]);
  assert.match(e.basis, /behaviour itself was not demonstrated/);
  // Provenance: where, at which commit, who reported it, with which recorded tool calls.
  assert.deepEqual(
    [e.repository, e.commit, e.file, e.line_start, e.agent?.provider, e.agent?.model],
    ["oms-api", "a".repeat(40), "app/usecases/orders.go", 120, "claude", "opus"],
  );
  assert.deepEqual(e.tool_calls, [{ tool: "platform.search_code", calls: 2 }]);
});

test("without a platform-confirmed location a finding is INCONCLUSIVE, however it is worded", () => {
  const e = codeFindingEntry(
    code({
      title: "Definitely a critical N+1 query, confirmed by careful analysis",
      code_evidence: { status: "missing", reason: "the agent made no code-intelligence call" },
      commit: null,
      tools: [],
      attempt_id: null,
    }),
    [],
  );
  assert.equal(e.status, "inconclusive");
  assert.equal(results(e).location, "not_checked");
  assert.equal(results(e).source_revision, "not_checked");
  assert.equal(e.agent, null);
  assert.equal(e.not_checked.length, 5);
});

test("a fix run's proof moves a finding to REPRODUCED and VERIFIED; a failed one never reads as a pass", () => {
  const reproduced = codeFindingEntry(
    code({ proof_verdict: "PARTIAL", proof_run_id: 30, proof_reproduction: "verified" }),
    [],
  );
  assert.equal(reproduced.status, "reproduced");
  assert.equal(
    results(reproduced).confirmation,
    "not_checked",
    "a PARTIAL proof is not a confirmation",
  );
  const verified = codeFindingEntry(
    code({ proof_verdict: "VERIFIED", proof_run_id: 30, proof_reproduction: "verified" }),
    [],
  );
  assert.equal(verified.status, "verified");
  assert.deepEqual(verified.confirmation, {
    kind: "proof_of_fix",
    ref: "run #30",
    outcome: "VERIFIED",
  });
  const notReproduced = codeFindingEntry(
    code({ proof_verdict: "FAILED", proof_run_id: 31, proof_reproduction: "invalid" }),
    [],
  );
  assert.deepEqual(
    [results(notReproduced).reproduction, results(notReproduced).confirmation],
    ["failed", "failed"],
  );
  assert.equal(
    notReproduced.status,
    "observed",
    "failing to reproduce is not proof of a false positive",
  );
});

test("bug-hunt findings: confirmed, suspected, blocked and rejected map to their own evidence status", () => {
  const confirmed = bugFindingEntry(bug(), []);
  assert.equal(confirmed.status, "verified");
  assert.deepEqual(confirmed.verifier, { provider: "codex", model: "gpt", attempt_id: 91 });
  assert.equal(confirmed.confidence, 0.9);
  assert.deepEqual([confirmed.line_start, confirmed.line_end], [40, 58]);

  const suspected = bugFindingEntry(
    bug({
      bug_verification_status: "SUSPECTED",
      reproduction_outcome: "not_reproduced",
      basis: "the verifier's reproduction test PASSED on the investigated revision",
    }),
    [],
  );
  assert.equal(suspected.status, "observed");
  assert.equal(results(suspected).reproduction, "failed");
  assert.equal(results(suspected).independent_verification, "not_checked");

  // The reproduction could not run: that is "not checked", not "does not reproduce".
  const blocked = bugFindingEntry(
    bug({ bug_verification_status: "BLOCKED", reproduction_outcome: "timeout", file_blob: null }),
    [],
  );
  assert.equal(blocked.status, "inconclusive");
  assert.equal(results(blocked).reproduction, "not_checked");
  assert.match(
    blocked.checks.find((c) => c.name === "reproduction")!.detail,
    /could not run \(timeout\)/,
  );

  const rejected = bugFindingEntry(
    bug({
      bug_verification_status: "REJECTED",
      reproduction_outcome: null,
      basis: "independent verifier: REJECTED",
    }),
    [],
  );
  assert.equal(rejected.status, "rejected");
  assert.match(rejected.basis, /independent verifier rejected/);
  // Older findings carry the outcome only in their basis line.
  const legacy = bugFindingEntry(bug({ reproduction_outcome: null }), []);
  assert.equal(results(legacy).reproduction, "passed");
});

test("a person can reject a finding as a false positive and take it back; the history stays", () => {
  const at = "2026-11-22T10:00:00Z";
  const rejected = bugFindingEntry(bug(), [
    { decision: "rejected", by: "lead", reason: "the counter is guarded by the caller", at },
  ]);
  assert.equal(rejected.status, "rejected");
  assert.equal(rejected.basis, "a person marked it a false positive");
  const reinstated = bugFindingEntry(bug(), [
    { decision: "reinstated", by: "lead", reason: "the guard is not on this path", at },
    { decision: "rejected", by: "lead", reason: "the counter is guarded by the caller", at },
  ]);
  assert.equal(reinstated.status, "verified", "back to what the checks support");
  assert.equal(reinstated.adjudications.length, 2);
  assert.equal(deriveStatus([], null).status, "inconclusive");
});
