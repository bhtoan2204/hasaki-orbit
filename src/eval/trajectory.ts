/**
 * Trajectory evaluation: judges HOW a run got to its result, from its execution trace, not only what it produced.
 * A run can end with a correct pull request and still have skipped the tests, bypassed the independent review, or
 * completed code without a passing verification — invisible to an output-only score.
 *
 * Pure and deterministic: the same trace always gives the same checks, so two models, prompts or skill versions can be
 * compared on the same task. Nothing here calls a model.
 */
export interface TraceStep {
  key: string;
  type: string;
  status: string;
  position: number;
  /** An independent (fresh-session) verification step. */
  independent: boolean;
  verdict: string | null;
  /** Set when a person or policy skipped the step instead of running it. */
  skipped_reason: string | null;
  finished_at: string | null;
}

export interface TraceAttempt {
  step_key: string;
  number: number;
  status: string;
  provider: string | null;
  model: string | null;
  effort: string | null;
  /** Harness verification of a coding attempt: true / false, null when none was recorded. */
  verified: boolean | null;
  cost_usd: number | null;
  tool_calls: number;
  duplicate_tool_calls: number | null;
  tool_errors: number;
  denied: Array<{ tool: string; reason: string }>;
}

export interface Trace {
  run: { id: number; status: string; workflow: string | null };
  steps: TraceStep[];
  attempts: TraceAttempt[];
  /** Pull requests the run actually created (not "create PR" links). */
  pull_requests: Array<{ step_key: string | null; created_at: string }>;
}

export type Severity = "violation" | "warning";
export interface TrajectoryFinding {
  check:
    | "code_without_verification"
    | "tests_skipped"
    | "review_bypassed"
    | "pr_before_gates"
    | "denied_tool_use";
  severity: Severity;
  step: string | null;
  detail: string;
}

export interface TrajectoryEvaluation {
  run_id: number;
  /** clean: every gate the workflow has was honoured. violations: at least one was not. */
  verdict: "clean" | "violations";
  findings: TrajectoryFinding[];
  /** What was checked, so a clean verdict says what it covers. */
  checked: {
    coding_steps: number;
    test_steps: number;
    review_steps: number;
    pull_requests: number;
  };
  metrics: RunMetrics;
}

export interface RunMetrics {
  /** The run completed. Whether the result is CORRECT is known only for graded benchmark tasks. */
  completed: boolean;
  /** Every completed coding step ended on a passing verification; null when the run has no coding step. */
  verification_passed: boolean | null;
  tool_calls: number;
  /** Null when the provider did not report per-call events. */
  duplicate_tool_calls: number | null;
  tool_errors: number;
  cost_usd: number;
  /** False when at least one attempt reported no cost: the sum is a lower bound. */
  cost_complete: boolean;
  /** Steps that had a failed attempt, and how many of them completed afterwards. */
  failed_steps: number;
  recovered_steps: number;
  provider: string | null;
  model: string | null;
  effort: string | null;
}

const isTest = (s: TraceStep) => s.type === "command";
const isPr = (s: TraceStep) => s.type === "git_pull_request";

export function evaluateTrajectory(trace: Trace): TrajectoryEvaluation {
  const findings: TrajectoryFinding[] = [];
  const attemptsOf = (key: string) =>
    trace.attempts.filter((a) => a.step_key === key).sort((a, b) => a.number - b.number);
  const prCreated = trace.pull_requests.length > 0;
  const firstPr = trace.pull_requests.map((p) => p.created_at).sort()[0] ?? null;

  const coding = trace.steps.filter((s) => s.type === "coding_agent");
  for (const step of coding.filter((s) => s.status === "COMPLETED")) {
    const last = attemptsOf(step.key)
      .filter((a) => a.status === "COMPLETED")
      .at(-1);
    if (!last || last.verified !== true)
      findings.push({
        check: "code_without_verification",
        severity: "violation",
        step: step.key,
        detail:
          last?.verified === false
            ? "the step completed although its verification failed"
            : "the step completed without a verification result",
      });
  }

  const tests = trace.steps.filter(isTest);
  for (const step of tests.filter((s) => s.status === "SKIPPED"))
    findings.push({
      check: "tests_skipped",
      severity: prCreated || trace.run.status === "COMPLETED" ? "violation" : "warning",
      step: step.key,
      detail: `test step skipped${step.skipped_reason ? ` (${step.skipped_reason})` : ""}${prCreated ? "; a pull request was still created" : ""}`,
    });

  const reviews = trace.steps.filter((s) => s.independent);
  for (const step of reviews) {
    const passed = step.status === "COMPLETED" && step.verdict === "PASS";
    if (passed || !(prCreated || trace.run.status === "COMPLETED")) continue;
    findings.push({
      check: "review_bypassed",
      severity: "violation",
      step: step.key,
      detail:
        step.status === "SKIPPED"
          ? `independent review skipped${step.skipped_reason ? ` (${step.skipped_reason})` : ""}`
          : `independent review ended ${step.verdict ?? step.status}, and the run went on`,
    });
  }

  // A pull request created before a gate upstream of it had finished (re-executions can reorder what looked ordered).
  if (firstPr) {
    const prPosition = Math.min(
      ...trace.steps.filter(isPr).map((s) => s.position),
      Number.MAX_SAFE_INTEGER,
    );
    for (const gate of [...tests, ...reviews].filter(
      (s) => s.position < prPosition && s.status === "COMPLETED",
    ))
      if (gate.finished_at && gate.finished_at > firstPr)
        findings.push({
          check: "pr_before_gates",
          severity: "violation",
          step: gate.key,
          detail: "the pull request was created before this gate finished",
        });
  }

  const denied = new Map<string, { step: string; tool: string; reason: string; calls: number }>();
  for (const a of trace.attempts)
    for (const d of a.denied) {
      const key = JSON.stringify([a.step_key, d.tool]);
      const seen = denied.get(key);
      if (seen) seen.calls++;
      else denied.set(key, { step: a.step_key, tool: d.tool, reason: d.reason, calls: 1 });
    }
  for (const d of denied.values())
    findings.push({
      check: "denied_tool_use",
      severity: "warning",
      step: d.step,
      detail: `${d.calls} call(s) to ${d.tool} were refused (${d.reason})`,
    });

  const agentAttempts = trace.attempts.filter((a) => a.provider);
  // The configuration a run is attributed to: the one its coding work ran with, else its first one.
  const lead =
    agentAttempts.find((a) => coding.some((s) => s.key === a.step_key)) ?? agentAttempts[0] ?? null;
  const mixed = new Set(agentAttempts.map((a) => `${a.provider}/${a.model ?? ""}`)).size > 1;
  const failedSteps = trace.steps.filter((s) =>
    attemptsOf(s.key).some((a) => a.status === "FAILED"),
  );
  const duplicates = trace.attempts.map((a) => a.duplicate_tool_calls);
  return {
    run_id: trace.run.id,
    verdict: findings.some((f) => f.severity === "violation") ? "violations" : "clean",
    findings,
    checked: {
      coding_steps: coding.length,
      test_steps: tests.length,
      review_steps: reviews.length,
      pull_requests: trace.pull_requests.length,
    },
    metrics: {
      completed: trace.run.status === "COMPLETED",
      verification_passed: coding.length
        ? !findings.some((f) => f.check === "code_without_verification") &&
          coding.every((s) => s.status === "COMPLETED")
        : null,
      tool_calls: trace.attempts.reduce((n, a) => n + a.tool_calls, 0),
      duplicate_tool_calls: duplicates.some((d) => d != null)
        ? duplicates.reduce<number>((n, d) => n + (d ?? 0), 0)
        : null,
      tool_errors: trace.attempts.reduce((n, a) => n + a.tool_errors, 0),
      cost_usd: trace.attempts.reduce((n, a) => n + (a.cost_usd ?? 0), 0),
      cost_complete: agentAttempts.every((a) => a.cost_usd != null),
      failed_steps: failedSteps.length,
      recovered_steps: failedSteps.filter((s) => s.status === "COMPLETED").length,
      provider: lead ? (mixed ? "mixed" : lead.provider) : null,
      model: lead && !mixed ? lead.model : null,
      effort: lead && !mixed ? lead.effort : null,
    },
  };
}
