/**
 * Evidence & provenance ledger: every finding an agent reports, with where it came from and what actually backs it.
 *
 * A finding is a claim until something other than its author's wording supports it. The ledger says, per finding:
 * the repository, commit and lines it is about; which agent and model reported it and with which tool calls; what
 * the platform checked; and what nobody checked. Each check has one of three results, and the difference between the
 * last two is the point of this module:
 *
 *   passed        the platform (or an independent verifier) checked it and it held
 *   failed        it was checked and did not hold
 *   not_checked   nobody checked it — NOT a pass, however convincing the report reads
 *
 * The status is derived from the checks, never taken from the report:
 *
 *   observed      the agent saw a sign of it, at a location the platform confirmed exists
 *   reproduced    a platform-run reproduction demonstrated it
 *   verified      independent evidence confirms it (an independent verification, or a verified Proof-of-Fix)
 *   rejected      false positive: an independent verifier rejected it, or a person did
 *   inconclusive  not enough evidence even to call it observed
 *
 * This is a read model over what the platform already stores (code-scan findings, bug-hunt findings); only a
 * person's own decisions about an entry are stored by the ledger itself.
 */
export const LEDGER_STATUSES = [
  "observed",
  "reproduced",
  "verified",
  "rejected",
  "inconclusive",
] as const;
export type LedgerStatus = (typeof LEDGER_STATUSES)[number];
export type CheckResult = "passed" | "failed" | "not_checked";
export const CHECKS = [
  "source_revision",
  "location",
  "reproduction",
  "independent_verification",
  "confirmation",
] as const;
export type CheckName = (typeof CHECKS)[number];

export interface LedgerCheck {
  name: CheckName;
  result: CheckResult;
  detail: string;
}

export interface LedgerEntry {
  id: string;
  source: "code_scan" | "bug_hunt";
  statement: string;
  category: string;
  repository: string;
  commit: string | null;
  file: string;
  line_start: number | null;
  line_end: number | null;
  /** Who reported it. Null when the attempt is no longer known. */
  agent: { provider: string | null; model: string | null; attempt_id: number | null } | null;
  /** Who verified it independently, when someone did. */
  verifier: { provider: string | null; model: string | null; attempt_id: number | null } | null;
  /** The tool calls behind it: recorded by the platform, not listed by the agent. */
  tool_calls: Array<{ tool: string; calls: number }>;
  /** The test, reproduction or proof that confirms (or failed to confirm) it. */
  confirmation: { kind: string; ref: string; outcome: string } | null;
  /** As the agent stated it (0..1), when it stated one. Not evidence. */
  confidence: number | null;
  status: LedgerStatus;
  /** One line: why the status is what it is. */
  basis: string;
  checks: LedgerCheck[];
  /** The names of every check nobody ran. */
  not_checked: CheckName[];
  run_id: number | null;
  reported_at: string;
  /** A person's decisions about this entry, newest first. */
  adjudications: Array<{
    decision: "rejected" | "reinstated";
    by: string;
    reason: string;
    at: string;
  }>;
}

const check = (name: CheckName, result: CheckResult, detail: string): LedgerCheck => ({
  name,
  result,
  detail,
});

/** The status the checks support. A person's latest decision can only reject or take a rejection back. */
export function deriveStatus(
  checks: LedgerCheck[],
  adjudication: "rejected" | "reinstated" | null,
): { status: LedgerStatus; basis: string } {
  const of = (name: CheckName) => checks.find((c) => c.name === name)?.result ?? "not_checked";
  if (adjudication === "rejected")
    return { status: "rejected", basis: "a person marked it a false positive" };
  if (of("independent_verification") === "failed")
    return { status: "rejected", basis: "an independent verifier rejected it" };
  if (of("independent_verification") === "passed")
    return { status: "verified", basis: "an independent verification confirmed it" };
  if (of("confirmation") === "passed")
    return { status: "verified", basis: "a platform-verified proof confirms it" };
  if (of("reproduction") === "passed")
    return { status: "reproduced", basis: "a platform-run reproduction demonstrated it" };
  if (of("location") === "passed")
    return {
      status: "observed",
      basis:
        "reported at a location the platform confirmed; the behaviour itself was not demonstrated",
    };
  return {
    status: "inconclusive",
    basis: "nothing but the report supports it: its location was not confirmed by the platform",
  };
}

const finish = (entry: Omit<LedgerEntry, "status" | "basis" | "not_checked">): LedgerEntry => {
  const latest = entry.adjudications[0]?.decision ?? null;
  return {
    ...entry,
    ...deriveStatus(entry.checks, latest),
    not_checked: entry.checks.filter((c) => c.result === "not_checked").map((c) => c.name),
  };
};

export interface CodeFindingRow {
  id: number;
  title: string;
  kind: string;
  repo: string;
  file: string;
  line: number | null;
  code_evidence: { status?: string; reason?: string; calls?: number[] } | null;
  commit: string | null;
  last_scan_run_id: number | null;
  last_seen_at: string;
  agent_provider: string | null;
  agent_model: string | null;
  attempt_id: number | null;
  tools: Array<{ tool: string; calls: number }> | null;
  /** The newest Proof-of-Fix among the fix runs started for this finding. */
  proof_verdict: string | null;
  proof_run_id: number | null;
  proof_reproduction: string | null;
}

export function codeFindingEntry(
  row: CodeFindingRow,
  adjudications: LedgerEntry["adjudications"],
): LedgerEntry {
  const grounded = row.code_evidence?.status === "verified";
  const checks = [
    row.commit
      ? check(
          "source_revision",
          "passed",
          `the scan pinned ${row.repo} at ${row.commit.slice(0, 12)}`,
        )
      : check("source_revision", "not_checked", "the scan recorded no commit for this repository"),
    grounded
      ? check(
          "location",
          "passed",
          "one of the agent's own code-intelligence results shows this file",
        )
      : check(
          "location",
          "not_checked",
          row.code_evidence?.reason ?? "no recorded tool result shows this file",
        ),
    row.proof_reproduction === "verified"
      ? check(
          "reproduction",
          "passed",
          `fails before the fix, passes after (run #${row.proof_run_id})`,
        )
      : row.proof_reproduction === "invalid"
        ? check(
            "reproduction",
            "failed",
            `the regression test does not reproduce it (run #${row.proof_run_id})`,
          )
        : check("reproduction", "not_checked", "a code scan reads code; it does not run it"),
    check(
      "independent_verification",
      "not_checked",
      "code-scan findings are not independently verified",
    ),
    row.proof_verdict === "VERIFIED"
      ? check("confirmation", "passed", `Proof-of-Fix VERIFIED (run #${row.proof_run_id})`)
      : row.proof_verdict === "FAILED"
        ? check("confirmation", "failed", `Proof-of-Fix FAILED (run #${row.proof_run_id})`)
        : check(
            "confirmation",
            "not_checked",
            row.proof_verdict
              ? `Proof-of-Fix is ${row.proof_verdict} (run #${row.proof_run_id}): not a confirmation`
              : "no test, benchmark or fix proof exists for it",
          ),
  ];
  return finish({
    id: `code-${row.id}`,
    source: "code_scan",
    statement: row.title,
    category: row.kind,
    repository: row.repo,
    commit: row.commit,
    file: row.file,
    line_start: row.line,
    line_end: row.line,
    agent: row.attempt_id
      ? { provider: row.agent_provider, model: row.agent_model, attempt_id: Number(row.attempt_id) }
      : null,
    verifier: null,
    tool_calls: row.tools ?? [],
    confirmation: row.proof_verdict
      ? { kind: "proof_of_fix", ref: `run #${row.proof_run_id}`, outcome: row.proof_verdict }
      : null,
    confidence: null,
    checks,
    run_id: row.last_scan_run_id == null ? null : Number(row.last_scan_run_id),
    reported_at: row.last_seen_at,
    adjudications,
  });
}

export interface BugFindingRow {
  id: number;
  title: string | null;
  category: string;
  repository: string;
  commit: string;
  file_path: string;
  line_start: number;
  line_end: number;
  file_blob: string | null;
  bug_verification_status: "CONFIRMED" | "SUSPECTED" | "REJECTED" | "BLOCKED";
  basis: string;
  confidence: number | null;
  reproduction_outcome: string | null;
  run_id: number;
  created_at: string;
  agent_provider: string | null;
  agent_model: string | null;
  hunter_attempt_id: number | null;
  verifier_provider: string | null;
  verifier_model: string | null;
  verification_attempt_id: number | null;
  tools: Array<{ tool: string; calls: number }> | null;
}

export function bugFindingEntry(
  row: BugFindingRow,
  adjudications: LedgerEntry["adjudications"],
): LedgerEntry {
  // The reproduction outcome as stored; older findings only say it in the basis line.
  const outcome =
    row.reproduction_outcome ??
    (/reproduction test failed as claimed/.test(row.basis)
      ? "reproduced"
      : /reproduction test PASSED/.test(row.basis)
        ? "not_reproduced"
        : null);
  const status = row.bug_verification_status;
  const checks = [
    check(
      "source_revision",
      "passed",
      `investigated at ${row.repository}@${row.commit.slice(0, 12)}`,
    ),
    row.file_blob
      ? check("location", "passed", "the platform read this file at the investigated commit")
      : check("location", "not_checked", "the file was not read back at the investigated commit"),
    outcome === "reproduced"
      ? check(
          "reproduction",
          "passed",
          "the platform's isolated reproduction test failed as claimed",
        )
      : outcome === "not_reproduced"
        ? check(
            "reproduction",
            "failed",
            "the reproduction test passed: the defect was not demonstrated",
          )
        : check(
            "reproduction",
            "not_checked",
            outcome ? `the reproduction could not run (${outcome})` : "no reproduction was run",
          ),
    status === "CONFIRMED"
      ? check("independent_verification", "passed", row.basis)
      : status === "REJECTED"
        ? check("independent_verification", "failed", row.basis)
        : check("independent_verification", "not_checked", row.basis),
    check("confirmation", "not_checked", "no fix proof is linked to this finding"),
  ];
  return finish({
    id: `bug-${row.id}`,
    source: "bug_hunt",
    statement: row.title || `${row.category} in ${row.file_path}`,
    category: row.category,
    repository: row.repository,
    commit: row.commit,
    file: row.file_path,
    line_start: row.line_start,
    line_end: row.line_end,
    agent: row.hunter_attempt_id
      ? {
          provider: row.agent_provider,
          model: row.agent_model,
          attempt_id: Number(row.hunter_attempt_id),
        }
      : null,
    verifier: row.verification_attempt_id
      ? {
          provider: row.verifier_provider,
          model: row.verifier_model,
          attempt_id: Number(row.verification_attempt_id),
        }
      : null,
    tool_calls: row.tools ?? [],
    confirmation: outcome ? { kind: "reproduction", ref: "isolated test", outcome } : null,
    confidence: row.confidence,
    checks,
    run_id: Number(row.run_id),
    reported_at: row.created_at,
    adjudications,
  });
}
