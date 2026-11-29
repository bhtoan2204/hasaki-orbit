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

export function buildVerificationVerdict(input: VerdictInput): VerdictReport | null {
  if (!input.coding.length) return null;
  const failed: string[] = [];
  const missing: string[] = [];
  const evidence: VerdictEvidence[] = [];
  const tested: Record<string, string> = {};
  let demonstrated = false;
  const same = (repo: string, a: string, b: string) =>
    a === b || (!!input.equivalent?.[repo]?.includes(a) && !!input.equivalent[repo].includes(b));
  let reproduction: VerdictReport["reproduction"] = "not_applicable";

  for (const { step, output } of input.coding) {
    const o = rec(output);
    const verification = rec(o.verification);
    Object.assign(tested, rec(o.tested_heads));
    if (verification.passed === false) failed.push(`${step}: platform verification failed`);
    else if (verification.passed !== true) missing.push(`${step}: no platform verification result`);
    const results = arr<Json>(verification.last);
    if (verification.passed === true && !results.length)
      missing.push(`${step}: verification passed but recorded no command result`);
    for (const r of results) {
      const repo = String(r.repo ?? "");
      const commit = String(rec(r.tested_state).head ?? r.commit_sha ?? tested[repo] ?? "") || null;
      const exit = typeof r.exit_code === "number" ? r.exit_code : null;
      const executed = rec(r.test_evidence).executed;
      const weakened = arr<string>(r.weakened);
      if (weakened.length)
        failed.push(`${repo}: tests weakened (${weakened.slice(0, 3).join("; ")})`);
      if (r.passed === true && r.status === "not_applicable") {
        // The platform itself decided no test applies to this change (an authorized decision, recorded as such):
        // there is nothing to measure, so it neither proves nor blocks. The independent review still has to pass.
        evidence.push({
          source: "platform",
          kind: "test_run",
          step,
          repository: repo,
          commit,
          exit_code: exit,
          detail: `verification not applicable (${String(r.note ?? "no test applies")}): nothing was measured`,
        });
      } else if (r.passed === true) {
        // A pass is evidence only with the three things that make it checkable.
        if (exit == null) missing.push(`${repo}: the test command has no recorded exit code`);
        if (typeof executed !== "number" || executed <= 0)
          missing.push(`${repo}: no test provably executed (no recognised runner report)`);
        if (!commit) missing.push(`${repo}: the tested source revision was not recorded`);
        if (exit != null && typeof executed === "number" && executed > 0 && commit) {
          demonstrated = true;
          evidence.push({
            source: "platform",
            kind: "test_run",
            step,
            repository: repo,
            commit,
            exit_code: exit,
            detail: `${executed} test(s) executed, exit code ${exit}`,
          });
        }
      }
      if (r.needs_review === true)
        missing.push(
          `${repo}: verification needs human review (${arr<string>(r.suspected).slice(0, 2).join("; ") || "soft signals"})`,
        );
    }
    // A defect fix (the coding step recorded a remediation or a proof) needs the defect reproduced before the fix.
    const proof = rec(o.regression_proof);
    const isFix = !!o.remediation || !!o.regression_proof || input.proofOfFix != null;
    if (isFix) {
      if (!o.regression_proof) {
        reproduction = "missing";
        missing.push(
          `${step}: no pre-fix reproduction (the test was not shown to fail before the fix)`,
        );
      } else if (proof.status === "verified") {
        const repo = String(proof.repo ?? "");
        const head = String(proof.head_sha ?? "");
        if (!repo || !head) {
          reproduction = "unmeasured";
          missing.push(`${step}: the reproduction has no repository or measured commit`);
        } else if (tested[repo] && !same(repo, tested[repo], head)) {
          reproduction = "unmeasured";
          missing.push(
            `${step}: the reproduction was measured on ${head.slice(0, 12)}, not the tested commit ${tested[repo].slice(0, 12)}`,
          );
        } else {
          reproduction = "verified";
          demonstrated = true;
          evidence.push({
            source: "platform",
            kind: "regression_proof",
            step,
            repository: repo,
            commit: head,
            exit_code: null,
            detail: `${String(proof.test_id ?? "test")}: ${String(proof.before)} before the fix (base ${String(proof.base_sha ?? "").slice(0, 12)}), ${String(proof.after)} after`,
          });
        }
      } else if (proof.status === "invalid") {
        reproduction = "invalid";
        failed.push(`${step}: reproduction invalid (${String(proof.reason ?? "")})`);
      } else {
        reproduction = "unmeasured";
        missing.push(`${step}: reproduction not measured (${String(proof.reason ?? "")})`);
      }
    }
  }

  for (const t of input.tests) {
    const o = rec(t.output);
    if (t.status === "SKIPPED") missing.push(`${t.step}: test step skipped`);
    else if (t.status === "FAILED" || (o.passed === false && !o.decision))
      failed.push(`${t.step}: test step failed`);
    else if (o.decision) missing.push(`${t.step}: test failures were accepted by a human`);
    else if (t.status === "COMPLETED" && o.passed === true)
      evidence.push({
        source: "platform",
        kind: "test_step",
        step: t.step,
        repository: null,
        commit: null,
        exit_code: null,
        detail: "test step passed",
      });
    else if (t.status !== "COMPLETED") missing.push(`${t.step}: test step did not complete`);
  }

  const independent = input.reviews.filter((r) => r.independent);
  if (!independent.length)
    missing.push(
      input.reviews.length
        ? "the review is not an independent verifier (the implementer cannot approve its own work)"
        : "no independent review",
    );
  for (const r of independent) {
    const o = rec(r.output);
    const heads = rec(o.verified_heads) as Record<string, string>;
    if (o.verdict === "FAIL") failed.push(`${r.step}: independent review FAIL`);
    else if (r.status !== "COMPLETED" || o.verdict !== "PASS")
      missing.push(`${r.step}: no independent review PASS (${String(o.verdict ?? r.status)})`);
    else {
      const other = Object.entries(tested).filter(
        ([repo, sha]) => heads[repo] && !same(repo, heads[repo], sha),
      );
      if (!Object.keys(heads).length)
        missing.push(`${r.step}: the review did not record the commit it judged`);
      else if (other.length)
        missing.push(
          `${r.step}: the review judged another commit than the tested one (${other.map(([repo]) => repo).join(", ")})`,
        );
      else
        evidence.push({
          source: "independent_reviewer",
          kind: "review",
          step: r.step,
          repository: Object.keys(heads).join(", ") || null,
          commit: Object.values(heads)[0] ?? null,
          exit_code: null,
          detail: "independent review PASS on the tested commit",
        });
    }
  }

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
