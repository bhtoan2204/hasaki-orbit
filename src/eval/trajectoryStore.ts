import { createHash } from "node:crypto";
import { one, pool, q } from "../db/pool.ts";
import { HttpError } from "../http/error.ts";
import { evaluateTrajectory, type Trace, type TraceAttempt, type TraceStep } from "./trajectory.ts";
import {
  buildVerificationVerdict,
  verdictInputFromSteps,
  type VerdictReport,
  type VerificationVerdict,
} from "../agent/verificationVerdict.ts";
import { scorecard, sharedTasks, type EvaluatedTask } from "./scorecard.ts";

/**
 * Reads execution traces out of the workflow tables and turns them into trajectory evaluations and scorecards.
 * Three bases of comparison, from the strongest to the weakest:
 *  - benchmark: the same graded tasks at the same commit under each configuration (controlled);
 *  - work item: every run of one task, whatever model or workflow version it used (same task, uncontrolled);
 *  - window: all runs of a period (observational: different tasks, so differences may be the tasks, not the agent).
 */
type MetricsJson = {
  cost_usd?: number | null;
  tool_calls?: Record<string, number>;
  tool_errors?: number;
  denied?: Array<{ tool: string; reason: string }>;
  tool_repeats?: { duplicate_calls?: number };
  verification?: { passed?: boolean };
  skills?: Array<{ key?: string; version?: number }>;
};

interface RunRow {
  id: number;
  status: string;
  workflow: string | null;
  version: number | null;
  work_item_id: number | null;
}

const sum = (calls: Record<string, number> | undefined) =>
  Object.values(calls ?? {}).reduce((a, b) => a + (Number(b) || 0), 0);

type LoadedTrace = Trace & { row: RunRow; skills: Set<string>; verification: VerdictReport | null };

async function loadTraces(runIds: number[]): Promise<Map<number, LoadedTrace>> {
  const out = new Map<number, LoadedTrace>();
  if (!runIds.length) return out;
  const [runs, steps, attempts, prs] = await Promise.all([
    q<RunRow>(
      pool,
      `SELECT r.id, r.status, r.definition_key AS workflow, v.version, r.work_item_id
         FROM workflow_runs r LEFT JOIN workflow_definition_versions v ON v.id = r.definition_version_id
        WHERE r.id = ANY($1)`,
      [runIds],
    ),
    q<TraceStep & { run_id: number }>(
      pool,
      `SELECT run_id, key, type, status, position, (config->>'independent' = 'true') AS independent,
              output->>'verdict' AS verdict,
              CASE WHEN status = 'SKIPPED' THEN COALESCE(output->>'reason', '') END AS skipped_reason,
              finished_at::text AS finished_at
         FROM workflow_steps WHERE run_id = ANY($1) ORDER BY run_id, position`,
      [runIds],
    ),
    q<{
      run_id: number;
      step_key: string;
      number: number;
      status: string;
      provider: string | null;
      model: string | null;
      effort: string | null;
      metrics: MetricsJson | null;
      verified: string | null;
    }>(
      pool,
      `SELECT a.run_id, s.key AS step_key, a.number, a.status, a.agent_provider AS provider, a.agent_model AS model,
              a.effective_agent->>'reasoning_effort' AS effort, a.metrics,
              COALESCE(a.output->'verification'->>'passed', a.metrics->'verification'->>'passed') AS verified
         FROM workflow_step_attempts a JOIN workflow_steps s ON s.id = a.step_id
        WHERE a.run_id = ANY($1) ORDER BY a.run_id, a.id`,
      [runIds],
    ),
    q<{ run_id: number; step_key: string | null; created_at: string }>(
      pool,
      `SELECT p.run_id, s.key AS step_key, p.created_at::text AS created_at
         FROM pull_requests p LEFT JOIN workflow_steps s ON s.id = p.step_id
        WHERE p.run_id = ANY($1) AND p.created`,
      [runIds],
    ),
  ]);
  for (const r of runs)
    out.set(Number(r.id), {
      row: r,
      skills: new Set(),
      verification: null,
      run: { id: Number(r.id), status: r.status, workflow: r.workflow },
      steps: [],
      attempts: [],
      pull_requests: [],
    });
  for (const { run_id, ...s } of steps)
    out.get(Number(run_id))?.steps.push({ ...s, independent: !!s.independent });
  for (const a of attempts) {
    const m = a.metrics ?? {};
    const attempt: TraceAttempt = {
      step_key: a.step_key,
      number: a.number,
      status: a.status,
      provider: a.provider,
      model: a.model,
      effort: a.effort,
      verified: a.verified == null ? null : a.verified === "true",
      cost_usd: a.metrics ? (m.cost_usd ?? null) : null,
      tool_calls: sum(m.tool_calls),
      duplicate_tool_calls: m.tool_repeats?.duplicate_calls ?? null,
      tool_errors: Number(m.tool_errors ?? 0),
      denied: Array.isArray(m.denied) ? m.denied : [],
    };
    const trace = out.get(Number(a.run_id));
    trace?.attempts.push(attempt);
    for (const s of Array.isArray(m.skills) ? m.skills : [])
      if (s?.key) trace?.skills.add(`${s.key}@${s.version ?? "?"}`);
  }
  for (const { run_id, ...p } of prs) out.get(Number(run_id))?.pull_requests.push(p);
  // The verification verdict reads stored step outputs: what the platform measured, never what an agent said.
  const [outputs, proofs] = await Promise.all([
    q<{
      run_id: number;
      key: string;
      type: string;
      status: string;
      independent: boolean;
      review: boolean;
      output: unknown;
    }>(
      pool,
      `SELECT run_id, key, type, status, (config->>'independent' = 'true') AS independent,
              (type = 'agent' AND output ? 'verdict') AS review, output
         FROM workflow_steps
        WHERE run_id = ANY($1) AND (type IN ('coding_agent', 'command') OR output ? 'verdict'
              OR config->>'independent' = 'true')
        ORDER BY run_id, position`,
      [runIds],
    ),
    q<{ run_id: number; verdict: VerificationVerdict }>(
      pool,
      "SELECT DISTINCT ON (run_id) run_id, verdict FROM fix_proofs WHERE run_id = ANY($1) ORDER BY run_id, id DESC",
      [runIds],
    ),
  ]);
  for (const [runId, trace] of out) {
    const mine = outputs.filter((o) => Number(o.run_id) === runId);
    trace.verification = buildVerificationVerdict(
      verdictInputFromSteps(mine, proofs.find((p) => Number(p.run_id) === runId)?.verdict ?? null),
    );
  }
  return out;
}

/** provider / model / effort, and the workflow version (its prompts and gates) the run executed. */
function variantOf(
  m: { provider: string | null; model: string | null; effort: string | null },
  row: { workflow: string | null; version: number | null },
) {
  const agent = m.provider
    ? [m.provider, m.model ?? "default model", m.effort].filter(Boolean).join(" / ")
    : "no agent";
  return `${agent} · ${row.workflow ?? "workflow"}${row.version ? ` v${row.version}` : ""}`;
}

export async function runTrajectory(runId: number) {
  const trace = (await loadTraces([runId])).get(runId);
  if (!trace) throw new HttpError(404, "not found");
  const evaluation = evaluateTrajectory(trace);
  return {
    ...evaluation,
    variant: variantOf(evaluation.metrics, trace.row),
    /** The skill versions this run was given ("key@version"): part of what a configuration is. */
    skills: [...trace.skills].sort(),
    /** The evidence-only verification verdict of the change; null when the run changed no code. */
    verification: trace.verification,
  };
}

/** A short, stable name for the exact set of skill versions a run was given: equal sets, equal name. */
export function skillFingerprint(skills: Iterable<string>) {
  const list = [...skills].sort();
  return list.length
    ? `skills ${createHash("sha256").update(list.join("\n")).digest("hex").slice(0, 6)} (${list.length})`
    : "";
}

export type EvaluatedRun = EvaluatedTask & { skills: string[]; status: string };

/**
 * `withSkills`: make the skill versions part of the configuration name. Right when the runs did the same task (a
 * different skill version is then a different configuration); wrong across different tasks, which load different
 * skills for reasons that have nothing to do with versions.
 */
export async function evaluateRuns(runIds: number[], withSkills: boolean): Promise<EvaluatedRun[]> {
  return [...(await loadTraces(runIds)).values()].map((trace) => {
    const trajectory = evaluateTrajectory(trace);
    const fingerprint = withSkills ? skillFingerprint(trace.skills) : "";
    return {
      task: trace.row.work_item_id ? `work item ${trace.row.work_item_id}` : `run ${trace.row.id}`,
      variant: `${variantOf(trajectory.metrics, trace.row)}${fingerprint ? ` · ${fingerprint}` : ""}`,
      trajectory,
      graded: null,
      verification: trace.verification?.verdict ?? null,
      skills: [...trace.skills].sort(),
      status: trace.row.status,
    };
  });
}

/** What each configuration's skill set has that the others do not (the versions that actually differ). */
export function skillDifferences(runs: EvaluatedRun[]) {
  const byVariant = new Map<string, Set<string>>();
  for (const r of runs)
    byVariant.set(r.variant, new Set([...(byVariant.get(r.variant) ?? []), ...r.skills]));
  const sets = [...byVariant.values()];
  const common = new Set([...(sets[0] ?? [])].filter((s) => sets.every((x) => x.has(s))));
  return [...byVariant.entries()].map(([variant, skills]) => ({
    variant,
    only_here: [...skills].filter((s) => !common.has(s)).sort(),
  }));
}

const NOT_GRADED =
  "These runs are not graded: success means the run completed with a clean trajectory, and regression and false-positive rates cannot be measured. Use a benchmark suite for those.";

/** Every finished run of one work item: the same task under each configuration that was tried on it. */
export async function workItemScorecard(workItemId: number) {
  const runs = await q<{ id: number }>(
    pool,
    `SELECT id FROM workflow_runs WHERE work_item_id = $1 AND status IN ('COMPLETED', 'FAILED', 'CANCELED')
      ORDER BY id DESC LIMIT 200`,
    [workItemId],
  );
  const tasks = await evaluateRuns(
    runs.map((r) => Number(r.id)),
    true,
  );
  return {
    basis: "work_item" as const,
    rows: scorecard(tasks),
    skill_differences: skillDifferences(tasks),
    runs: tasks.map((t) => ({
      run_id: t.trajectory.run_id,
      variant: t.variant,
      verdict: t.trajectory.verdict,
      findings: t.trajectory.findings,
      completed: t.trajectory.metrics.completed,
    })),
    limitations: [NOT_GRADED, "Runs of one work item are not independent samples."],
  };
}

/** Finished runs of a period. Observational: the configurations did not run the same tasks. */
export async function windowScorecard(o: {
  ownerId: number | null;
  days: number;
  workflow: string | null;
}) {
  const runs = await q<{ id: number }>(
    pool,
    `SELECT r.id FROM workflow_runs r
      WHERE r.status IN ('COMPLETED', 'FAILED', 'CANCELED')
        AND r.created_at > now() - make_interval(days => $2)
        AND ($1::bigint IS NULL OR r.owner_id = $1)
        AND ($3::text IS NULL OR r.definition_key = $3)
        AND NOT EXISTS (SELECT 1 FROM evaluation_runs e WHERE e.workflow_run_id = r.id)
      ORDER BY r.id DESC LIMIT 1000`,
    [o.ownerId, o.days, o.workflow],
  );
  const tasks = await evaluateRuns(
    runs.map((r) => Number(r.id)),
    false,
  );
  return {
    basis: "window" as const,
    days: o.days,
    workflow: o.workflow,
    runs: tasks.length,
    rows: scorecard(tasks),
    limitations: [
      NOT_GRADED,
      "Observational: each configuration ran different tasks, so a difference may come from the tasks, not the agent.",
    ],
  };
}

/**
 * Benchmark evaluations side by side: the controlled comparison. Each case is graded by hidden acceptance tests, and
 * its trajectory is the trace of the step that ran it. Evaluations of different suites are refused.
 */
export async function benchmarkScorecard(evaluationIds: number[], viewerId: number) {
  const evaluations = await q<{
    id: number;
    suite_id: number;
    workflow_run_id: number | null;
    configuration_hash: string;
    constraints_hash: string;
  }>(
    pool,
    `SELECT e.id, e.suite_id, e.workflow_run_id, e.configuration_hash, e.constraints_hash
       FROM evaluation_runs e WHERE e.id = ANY($1) AND (e.owner_id = $2 OR e.visibility = 'team')`,
    [evaluationIds, viewerId],
  );
  if (evaluations.length !== new Set(evaluationIds).size) throw new HttpError(404, "not found");
  if (new Set(evaluations.map((e) => e.suite_id)).size > 1)
    throw new HttpError(409, "evaluations of different suite versions cannot be compared");
  const traces = await loadTraces(
    evaluations.map((e) => Number(e.workflow_run_id)).filter((id) => id > 0),
  );
  const cases = await q<{
    evaluation_id: number;
    task_id: string;
    workflow_step_key: string;
    correct: boolean | null;
    regression: boolean | null;
    verdict: string | null;
  }>(
    pool,
    `SELECT cr.evaluation_id, c.task_id, cr.workflow_step_key, er.correct, er.regression, er.verdict
       FROM evaluation_case_runs cr JOIN benchmark_cases c ON c.id = cr.case_id
       LEFT JOIN eval_results er ON er.case_run_id = cr.id
      WHERE cr.evaluation_id = ANY($1)`,
    [evaluationIds],
  );
  const tasks: EvaluatedTask[] = [];
  for (const c of cases) {
    const evaluation = evaluations.find((e) => Number(e.id) === Number(c.evaluation_id))!;
    const whole = traces.get(Number(evaluation.workflow_run_id));
    const step = whole?.steps.find((s) => s.key === c.workflow_step_key);
    if (!whole || !step) continue;
    // One case = one step of the evaluation run: its trajectory is that step's attempts.
    const trajectory = evaluateTrajectory({
      run: { id: whole.run.id, status: step.status, workflow: whole.run.workflow },
      steps: [step],
      attempts: whole.attempts.filter((a) => a.step_key === step.key),
      pull_requests: [],
    });
    const m = trajectory.metrics;
    tasks.push({
      task: c.task_id,
      variant: `${m.provider ? [m.provider, m.model ?? "default model", m.effort].filter(Boolean).join(" / ") : "no agent"} · evaluation #${evaluation.id} (${evaluation.configuration_hash.slice(0, 8)})`,
      trajectory,
      graded:
        c.correct == null && c.regression == null && !c.verdict
          ? null
          : { correct: c.correct, regression: c.regression, verdict: c.verdict },
    });
  }
  const shared = sharedTasks(tasks);
  return {
    basis: "benchmark" as const,
    comparable: new Set(evaluations.map((e) => e.constraints_hash)).size === 1,
    shared_tasks: shared.length,
    /** Only tasks every evaluation ran count, so no configuration is scored on an easier subset. */
    rows: scorecard(tasks.filter((t) => shared.includes(t.task))),
    limitations: [
      ...(new Set(evaluations.map((e) => e.constraints_hash)).size > 1
        ? [
            "The evaluations ran under different constraints (cases, repetitions, validation or scoring).",
          ]
        : []),
      "Repetitions of one task are clustered observations, not independent samples.",
    ],
  };
}

export async function workItemOwner(id: number) {
  return one<{ owner_id: number | null }>(pool, "SELECT owner_id FROM work_items WHERE id = $1", [
    id,
  ]);
}
