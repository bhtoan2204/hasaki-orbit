import type { TrajectoryEvaluation } from "./trajectory.ts";

/**
 * The scorecard: one row per configuration (provider / model / effort, and the workflow version it ran), with the
 * numbers that say whether a change of model, prompt or skill made the agent better. Every rate carries its numerator
 * and denominator: a rate over three runs must not read like one over three hundred, and a metric nobody could measure
 * is null, never 0.
 */
export interface EvaluatedTask {
  /** What groups comparable work: a benchmark task id, or a work item. */
  task: string;
  variant: string;
  trajectory: TrajectoryEvaluation;
  /** Evidence-only verification verdict of the change (agent/verificationVerdict.ts); null when no code changed. */
  verification?: "VERIFIED" | "PARTIAL" | "INCONCLUSIVE" | "FAILED" | null;
  /** Graded benchmark tasks only (hidden acceptance tests); null for ordinary runs. */
  graded: { correct: boolean | null; regression: boolean | null; verdict: string | null } | null;
}

export interface Rate {
  value: number | null;
  numerator: number;
  denominator: number;
}
const rate = (numerator: number, denominator: number): Rate => ({
  value: denominator ? Math.round((numerator / denominator) * 1000) / 1000 : null,
  numerator,
  denominator,
});

export interface ScorecardRow {
  variant: string;
  tasks: number;
  /** Correct on graded tasks; "completed with a clean trajectory" where no grading exists (see success_basis). */
  task_success_rate: Rate;
  success_basis: "graded" | "completed_and_clean" | "mixed";
  verification_pass_rate: Rate;
  /**
   * Changes whose final verdict is VERIFIED: platform evidence on the tested commit, an independent PASS on that
   * commit and, for a defect fix, a pre-fix reproduction. Stricter than verification_pass_rate (tests passed).
   */
  verified_rate: Rate;
  /** Graded tasks whose existing tests broke. Not measurable outside benchmarks. */
  regression_rate: Rate;
  /** The reviewer rejected work the hidden tests accept. Not measurable outside benchmarks. */
  false_positive_rate: Rate;
  /** Share of tool calls that were not repeats of an identical call. */
  tool_efficiency: Rate;
  tool_calls_per_task: number | null;
  /** Total reported cost divided by successful tasks; null without a success or without any reported cost. */
  cost_per_successful_task: number | null;
  /** False when some attempts reported no cost: the figure above is then a lower bound. */
  cost_complete: boolean;
  /** Steps that failed an attempt and completed afterwards. */
  recovery_rate: Rate;
  /** Runs whose trace broke a gate (skipped tests, bypassed review, code without verification). */
  trajectory_violation_rate: Rate;
}

const successOf = (t: EvaluatedTask) =>
  t.graded?.correct != null
    ? t.graded.correct
    : t.trajectory.metrics.completed && t.trajectory.verdict === "clean";

export function scorecard(tasks: EvaluatedTask[]): ScorecardRow[] {
  const groups = new Map<string, EvaluatedTask[]>();
  for (const t of tasks) groups.set(t.variant, [...(groups.get(t.variant) ?? []), t]);
  return [...groups.entries()]
    .map(([variant, rows]) => {
      const metrics = rows.map((r) => r.trajectory.metrics);
      const graded = rows.filter((r) => r.graded?.correct != null);
      const successes = rows.filter(successOf).length;
      const verified = metrics.filter((m) => m.verification_passed != null);
      const regressionChecked = rows.filter((r) => r.graded?.regression != null);
      const judgedCorrect = graded.filter((r) => r.graded!.verdict && r.graded!.correct);
      const counted = metrics.filter((m) => m.duplicate_tool_calls != null);
      const calls = counted.reduce((n, m) => n + m.tool_calls, 0);
      const duplicates = counted.reduce((n, m) => n + (m.duplicate_tool_calls ?? 0), 0);
      const cost = metrics.reduce((n, m) => n + m.cost_usd, 0);
      return {
        variant,
        tasks: rows.length,
        task_success_rate: rate(successes, rows.length),
        success_basis:
          graded.length === rows.length
            ? ("graded" as const)
            : graded.length
              ? ("mixed" as const)
              : ("completed_and_clean" as const),
        verification_pass_rate: rate(
          verified.filter((m) => m.verification_passed).length,
          verified.length,
        ),
        verified_rate: rate(
          rows.filter((r) => r.verification === "VERIFIED").length,
          rows.filter((r) => r.verification != null).length,
        ),
        regression_rate: rate(
          regressionChecked.filter((r) => r.graded!.regression).length,
          regressionChecked.length,
        ),
        false_positive_rate: rate(
          judgedCorrect.filter((r) => r.graded!.verdict !== "PASS").length,
          judgedCorrect.length,
        ),
        tool_efficiency: rate(calls - duplicates, calls),
        tool_calls_per_task:
          Math.round((metrics.reduce((n, m) => n + m.tool_calls, 0) / rows.length) * 10) / 10,
        cost_per_successful_task:
          successes && cost > 0 ? Math.round((cost / successes) * 10000) / 10000 : null,
        cost_complete: metrics.every((m) => m.cost_complete),
        recovery_rate: rate(
          metrics.reduce((n, m) => n + m.recovered_steps, 0),
          metrics.reduce((n, m) => n + m.failed_steps, 0),
        ),
        trajectory_violation_rate: rate(
          rows.filter((r) => r.trajectory.verdict === "violations").length,
          rows.length,
        ),
      };
    })
    .sort((a, b) => b.tasks - a.tasks || a.variant.localeCompare(b.variant));
}

/** Tasks every listed variant ran: the only fair basis for "A is better than B". */
export function sharedTasks(tasks: EvaluatedTask[]) {
  const variants = new Set(tasks.map((t) => t.variant));
  const byTask = new Map<string, Set<string>>();
  for (const t of tasks) byTask.set(t.task, (byTask.get(t.task) ?? new Set()).add(t.variant));
  return [...byTask.entries()]
    .filter(([, seen]) => seen.size === variants.size)
    .map(([task]) => task);
}
