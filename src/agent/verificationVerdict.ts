/**
 * The final verification verdict of a code change, from evidence only.
 *
 * The rule: nobody verifies their own work, and a claim without evidence verifies nothing. The implementing agent's
 * summary, its "tests pass" and its own test names are never read here. What counts is what the platform measured
 * (commands it ran, their exit codes, the tests that provably executed, the commit they ran on, the before/after
 * regression proof) and what an INDEPENDENT reviewer concluded about that same commit. Every element VERIFIED needs
 * is named when it is missing, so PARTIAL always says what it is short of.
 *
 *   VERIFIED      every required element is present and consistent
 *   PARTIAL       something real was demonstrated, and at least one element is missing
 *   INCONCLUSIVE  nothing demonstrates the change either way
 *   FAILED        an element demonstrably failed (tests, weakened tests, invalid reproduction, reviewer FAIL)
 *
 * Bug-fix workflows persist a Proof-of-Fix (proofOfFix.ts), which also judges the root cause; where one exists the
 * final verdict is the stricter of the two. This verdict needs no workflow step: it is computed from stored outputs,
 * so every coding run has one.
 */
export const VERDICTS = ["VERIFIED", "PARTIAL", "INCONCLUSIVE", "FAILED"] as const;
export type VerificationVerdict = (typeof VERDICTS)[number];

type Json = Record<string, unknown>;
const rec = (v: unknown): Json =>
  v && typeof v === "object" && !Array.isArray(v) ? (v as Json) : {};
const arr = <T = unknown>(v: unknown): T[] => (Array.isArray(v) ? (v as T[]) : []);

export interface VerdictInput {
  /** Completed coding steps with their stored output. */
  coding: Array<{ step: string; output: unknown }>;
  /** Test (command) steps downstream of the change. */
  tests: Array<{ step: string; status: string; output: unknown }>;
  /** Review steps, and whether the workflow runs each as an independent (fresh-session) verifier. */
  reviews: Array<{ step: string; status: string; independent: boolean; output: unknown }>;
  /** The persisted Proof-of-Fix verdict of the run, when its workflow has one. */
  proofOfFix: VerificationVerdict | null;
  /**
   * Per repository, commits that carry the same change (the pushed head and what it was before a rebase or a base
   * merge, as the pre-publish gate established): evidence on one of them is evidence on the others.
   */
  equivalent?: Record<string, string[]>;
}

/** The verdict input from a run's step rows (what the platform stored, never an agent's own account). */
export function verdictInputFromSteps(
  steps: Array<{
    key: string;
    type: string;
    status: string;
    independent?: boolean;
    output?: unknown;
  }>,
  proofOfFix: VerificationVerdict | null,
  equivalent?: Record<string, string[]>,
): VerdictInput {
  return {
    coding: steps
      .filter((s) => s.type === "coding_agent" && s.status === "COMPLETED")
      .map((s) => ({ step: s.key, output: s.output })),
    tests: steps
      .filter((s) => s.type === "command")
      .map((s) => ({ step: s.key, status: s.status, output: s.output })),
    reviews: steps
      .filter((s) => s.type === "agent" && (s.independent || rec(s.output).verdict != null))
      .map((s) => ({
        step: s.key,
        status: s.status,
        independent: !!s.independent,
        output: s.output,
      })),
    proofOfFix,
    equivalent,
  };
}

export interface VerdictEvidence {
  /** Who produced it. Implementer statements are never evidence, so that source does not exist here. */
  source: "platform" | "independent_reviewer";
  kind: "test_run" | "regression_proof" | "test_step" | "review";
  step: string;
  repository: string | null;
  commit: string | null;
  exit_code: number | null;
  detail: string;
}

export interface VerdictReport {
  verdict: VerificationVerdict;
  /** What decided it. */
  reasons: string[];
  /** Everything VERIFIED still needs; empty exactly when the verdict is VERIFIED. */
  missing: string[];
  evidence: VerdictEvidence[];
  /** Whether a pre-fix reproduction was required (a defect fix) and what the platform measured. */
  reproduction: "verified" | "invalid" | "unmeasured" | "missing" | "not_applicable";
  proof_of_fix: VerificationVerdict | null;
}

const SEVERITY: Record<VerificationVerdict, number> = {
  VERIFIED: 0,
  PARTIAL: 1,
  INCONCLUSIVE: 2,
  FAILED: 3,
};
const stricter = (a: VerificationVerdict, b: VerificationVerdict) =>
  SEVERITY[a] >= SEVERITY[b] ? a : b;

/** What the assessment gathers as it goes through the steps. */
interface Assessment {
  failed: string[];
  missing: string[];
  evidence: VerdictEvidence[];
  /** The commit each repository was tested on. */
  tested: Record<string, string>;
  /** Something real was measured (separates PARTIAL from INCONCLUSIVE). */
  demonstrated: boolean;
  reproduction: VerdictReport["reproduction"];
  same: (repo: string, a: string, b: string) => boolean;
}

/** One repository's result of a coding step's verification: a pass is evidence only when it is checkable. */
function assessTestRun(a: Assessment, step: string, r: Json) {
  const repo = String(r.repo ?? "");
  const commit = String(rec(r.tested_state).head ?? r.commit_sha ?? a.tested[repo] ?? "") || null;
  const exit = typeof r.exit_code === "number" ? r.exit_code : null;
  const executed = rec(r.test_evidence).executed;
  const ran = typeof executed === "number" && executed > 0;
  const weakened = arr<string>(r.weakened);
  const run = (detail: string): VerdictEvidence => ({
    source: "platform",
    kind: "test_run",
    step,
    repository: repo,
    commit,
    exit_code: exit,
    detail,
  });
  if (weakened.length)
    a.failed.push(`${repo}: tests weakened (${weakened.slice(0, 3).join("; ")})`);
  if (r.needs_review === true)
    a.missing.push(
      `${repo}: verification needs human review (${arr<string>(r.suspected).slice(0, 2).join("; ") || "soft signals"})`,
    );
  if (r.passed !== true) return;
  if (r.status === "not_applicable") {
    // The platform itself decided no test applies to this change (an authorized decision, recorded as such):
    // there is nothing to measure, so it neither proves nor blocks. The independent review still has to pass.
    a.evidence.push(
      run(
        `verification not applicable (${String(r.note ?? "no test applies")}): nothing was measured`,
      ),
    );
    return;
  }
  if (exit == null) a.missing.push(`${repo}: the test command has no recorded exit code`);
  if (!ran) a.missing.push(`${repo}: no test provably executed (no recognised runner report)`);
  if (!commit) a.missing.push(`${repo}: the tested source revision was not recorded`);
  if (exit == null || !ran || !commit) return;
  a.demonstrated = true;
  a.evidence.push(run(`${executed} test(s) executed, exit code ${exit}`));
}

/** A defect fix needs the defect reproduced before the fix, by the platform, on the commit that was tested. */
function assessReproduction(a: Assessment, step: string, o: Json) {
  if (!o.regression_proof) {
    a.reproduction = "missing";
    a.missing.push(
      `${step}: no pre-fix reproduction (the test was not shown to fail before the fix)`,
    );
    return;
  }
  const proof = rec(o.regression_proof);
  if (proof.status === "invalid") {
    a.reproduction = "invalid";
    a.failed.push(`${step}: reproduction invalid (${String(proof.reason ?? "")})`);
    return;
  }
  a.reproduction = "unmeasured";
  if (proof.status !== "verified") {
    a.missing.push(`${step}: reproduction not measured (${String(proof.reason ?? "")})`);
    return;
  }
  const repo = String(proof.repo ?? "");
  const head = String(proof.head_sha ?? "");
  if (!repo || !head) {
    a.missing.push(`${step}: the reproduction has no repository or measured commit`);
    return;
  }
  if (a.tested[repo] && !a.same(repo, a.tested[repo], head)) {
    a.missing.push(
      `${step}: the reproduction was measured on ${head.slice(0, 12)}, not the tested commit ${a.tested[repo].slice(0, 12)}`,
    );
    return;
  }
  a.reproduction = "verified";
  a.demonstrated = true;
  a.evidence.push({
    source: "platform",
    kind: "regression_proof",
    step,
    repository: repo,
    commit: head,
    exit_code: null,
    detail: `${String(proof.test_id ?? "test")}: ${String(proof.before)} before the fix (base ${String(proof.base_sha ?? "").slice(0, 12)}), ${String(proof.after)} after`,
  });
}

function assessCoding(a: Assessment, step: string, output: unknown, hasProofOfFix: boolean) {
  const o = rec(output);
  const verification = rec(o.verification);
  Object.assign(a.tested, rec(o.tested_heads));
  if (verification.passed === false) a.failed.push(`${step}: platform verification failed`);
  else if (verification.passed !== true) a.missing.push(`${step}: no platform verification result`);
  const results = arr<Json>(verification.last);
  if (verification.passed === true && !results.length)
    a.missing.push(`${step}: verification passed but recorded no command result`);
  for (const r of results) assessTestRun(a, step, r);
  // A defect fix: the coding step recorded a remediation or a proof, or the run has a Proof-of-Fix.
  if (o.remediation || o.regression_proof || hasProofOfFix) assessReproduction(a, step, o);
}

function assessTestStep(a: Assessment, t: VerdictInput["tests"][number]) {
  const o = rec(t.output);
  if (t.status === "SKIPPED") a.missing.push(`${t.step}: test step skipped`);
  else if (t.status === "FAILED" || (o.passed === false && !o.decision))
    a.failed.push(`${t.step}: test step failed`);
  else if (o.decision) a.missing.push(`${t.step}: test failures were accepted by a human`);
  else if (t.status !== "COMPLETED") a.missing.push(`${t.step}: test step did not complete`);
  else if (o.passed === true)
    a.evidence.push({
      source: "platform",
      kind: "test_step",
      step: t.step,
      repository: null,
      commit: null,
      exit_code: null,
      detail: "test step passed",
    });
}

/** An independent reviewer's verdict counts only as a PASS, on the commit that was tested. */
function assessReview(a: Assessment, r: VerdictInput["reviews"][number]) {
  const o = rec(r.output);
  const heads = rec(o.verified_heads) as Record<string, string>;
  if (o.verdict === "FAIL") {
    a.failed.push(`${r.step}: independent review FAIL`);
    return;
  }
  if (r.status !== "COMPLETED" || o.verdict !== "PASS") {
    a.missing.push(`${r.step}: no independent review PASS (${String(o.verdict ?? r.status)})`);
    return;
  }
  if (!Object.keys(heads).length) {
    a.missing.push(`${r.step}: the review did not record the commit it judged`);
    return;
  }
  const other = Object.entries(a.tested).filter(
    ([repo, sha]) => heads[repo] && !a.same(repo, heads[repo], sha),
  );
  if (other.length) {
    a.missing.push(
      `${r.step}: the review judged another commit than the tested one (${other.map(([repo]) => repo).join(", ")})`,
    );
    return;
  }
  a.evidence.push({
    source: "independent_reviewer",
    kind: "review",
    step: r.step,
    repository: Object.keys(heads).join(", ") || null,
    commit: Object.values(heads)[0] ?? null,
    exit_code: null,
    detail: "independent review PASS on the tested commit",
  });
}

export function buildVerificationVerdict(input: VerdictInput): VerdictReport | null {
  if (!input.coding.length) return null;
  const a: Assessment = {
    failed: [],
    missing: [],
    evidence: [],
    tested: {},
    demonstrated: false,
    reproduction: "not_applicable",
    same: (repo, x, y) =>
      x === y || (!!input.equivalent?.[repo]?.includes(x) && !!input.equivalent[repo].includes(y)),
  };
  for (const { step, output } of input.coding)
    assessCoding(a, step, output, input.proofOfFix != null);
  for (const t of input.tests) assessTestStep(a, t);
  const independent = input.reviews.filter((r) => r.independent);
  if (!independent.length)
    a.missing.push(
      input.reviews.length
        ? "the review is not an independent verifier (the implementer cannot approve its own work)"
        : "no independent review",
    );
  for (const r of independent) assessReview(a, r);
  const { failed, missing, evidence, demonstrated, reproduction } = a;

  let verdict: VerificationVerdict;
  const reasons: string[] = [];
  if (failed.length) {
    verdict = "FAILED";
    reasons.push(...failed);
  } else if (!missing.length) {
    verdict = "VERIFIED";
    reasons.push(
      "platform-measured evidence on the tested commit and an independent PASS on that commit",
    );
  } else {
    verdict = demonstrated ? "PARTIAL" : "INCONCLUSIVE";
    reasons.push(
      demonstrated
        ? "part of the change is demonstrated by platform evidence; the elements below are missing"
        : "no platform evidence demonstrates the change",
    );
  }
  if (input.proofOfFix && SEVERITY[input.proofOfFix] > SEVERITY[verdict]) {
    reasons.push(
      `Proof-of-Fix is ${input.proofOfFix} (root cause and remediation): the stricter verdict applies`,
    );
    if (!missing.length) missing.push(`Proof-of-Fix is ${input.proofOfFix}`);
  }
  return {
    verdict: input.proofOfFix ? stricter(verdict, input.proofOfFix) : verdict,
    reasons,
    missing: [...new Set(missing)],
    evidence,
    reproduction,
    proof_of_fix: input.proofOfFix,
  };
}
