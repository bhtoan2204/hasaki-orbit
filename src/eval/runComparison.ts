import { z } from "zod";
import { one, pool, q } from "../db/pool.ts";
import { HttpError } from "../http/error.ts";
import { parseAgentProvider } from "../agent/provider.ts";
import { resolveStepAgent } from "../agent/stepAgent.ts";
import { cancelRun, startPendingRun, startRun } from "../workflow/engine.ts";
import type { RunRow, StepRow } from "../workflow/types.ts";
import { scorecard } from "./scorecard.ts";
import { evaluateRuns, skillDifferences, skillFingerprint } from "./trajectoryStore.ts";

/**
 * Run comparison: the same work item and workflow version, once per configuration. It is the controlled experiment on
 * a real task — "is Opus worth it for this kind of ticket?" — where the scorecard over unrelated runs can only observe.
 *
 * What is held fixed: the task, the workflow version (its prompts and gates), the owner's repository access, and the
 * independent reviewer (its model is not changed, so every configuration is judged by the same reviewer). What varies:
 * the provider, model and effort of the working agent steps. Each run cuts a branch of its own from the base branch.
 * The runs are real: they spend the owner's provider usage and stop at the workflow's own approval gates.
 */
const Variant = z
  .object({
    provider: z.string().trim().min(1).max(40),
    model: z.string().trim().max(200).optional(),
    reasoning_effort: z
      .enum(["none", "minimal", "low", "medium", "high", "xhigh", "max"])
      .optional(),
  })
  .strict();
const Request = z
  .object({
    workflow: z.string().trim().min(1).max(80),
    variants: z.array(Variant).min(2).max(5),
    start: z.boolean().default(true),
  })
  .strict();

const label = (v: z.infer<typeof Variant>) =>
  [v.provider, v.model || "default model", v.reasoning_effort].filter(Boolean).join(" / ");

export async function createRunComparison(actorId: number, workItemId: number, raw: unknown) {
  const parsed = Request.safeParse(raw);
  if (!parsed.success)
    throw new HttpError(400, parsed.error.issues[0]?.message ?? "invalid request");
  const input = parsed.data;
  for (const v of input.variants)
    if (!parseAgentProvider(v.provider))
      throw new HttpError(400, `unknown provider "${v.provider}"`);
  if (new Set(input.variants.map(label)).size !== input.variants.length)
    throw new HttpError(400, "each configuration must differ from the others");
  const comparison = await one<{ id: number }>(
    pool,
    "INSERT INTO run_comparisons (owner_id, work_item_id, definition_key) VALUES ($1, $2, $3) RETURNING id",
    [actorId, workItemId, input.workflow],
  );
  const id = Number(comparison!.id);
  const created: number[] = [];
  try {
    for (const [i, variant] of input.variants.entries()) {
      const run = await startRun({
        definitionKey: input.workflow,
        workItemId,
        ownerId: actorId,
        agentProvider: variant.provider,
        start: false,
        branchSuffix: `cmp${id}-${i + 1}`,
      });
      created.push(Number(run.id));
      await applyVariant(Number(run.id), variant);
      await q(
        pool,
        "INSERT INTO run_comparison_members (comparison_id, run_id, position, variant) VALUES ($1, $2, $3, $4)",
        [id, run.id, i + 1, JSON.stringify(variant)],
      );
    }
    // Every run exists and is configured before any of them starts: a bad configuration starts nothing.
    if (input.start) for (const runId of created) await startPendingRun(runId);
  } catch (e) {
    for (const runId of created)
      await cancelRun(runId, "run comparison could not be created").catch(() => undefined);
    await q(pool, "DELETE FROM run_comparisons WHERE id = $1", [id]);
    throw e instanceof HttpError ? e : new HttpError(400, (e as Error).message);
  }
  return runComparison(id);
}

/** The working agent steps get the variant; an independent reviewer keeps the configuration every run shares. */
async function applyVariant(runId: number, variant: z.infer<typeof Variant>) {
  const run = await one<RunRow>(pool, "SELECT * FROM workflow_runs WHERE id = $1", [runId]);
  const steps = await q<StepRow>(
    pool,
    "SELECT * FROM workflow_steps WHERE run_id = $1 AND type IN ('agent', 'coding_agent')",
    [runId],
  );
  for (const step of steps) {
    if (step.config?.independent === true) continue;
    const override = {
      provider: variant.provider,
      ...(variant.model ? { model: variant.model } : {}),
      ...(variant.reasoning_effort ? { reasoning_effort: variant.reasoning_effort } : {}),
    };
    // Rejects a model or effort the provider cannot run before anything is started.
    resolveStepAgent(run!, { ...step, agent_override: override });
    await q(pool, "UPDATE workflow_steps SET agent_override = $2 WHERE id = $1", [
      step.id,
      JSON.stringify(override),
    ]);
  }
}

const FINISHED = ["COMPLETED", "FAILED", "CANCELED"];

export async function runComparison(id: number) {
  const row = await one<{
    id: number;
    owner_id: number;
    work_item_id: number;
    definition_key: string;
    created_at: string;
  }>(pool, "SELECT * FROM run_comparisons WHERE id = $1", [id]);
  if (!row) throw new HttpError(404, "not found");
  const members = await q<{ run_id: number; position: number; variant: z.infer<typeof Variant> }>(
    pool,
    "SELECT run_id, position, variant FROM run_comparison_members WHERE comparison_id = $1 ORDER BY position",
    [id],
  );
  const evaluated = await evaluateRuns(
    members.map((m) => Number(m.run_id)),
    false,
  );
  // Named by what was asked for, plus the skill versions each run was actually given.
  const runs = members.map((m) => {
    const e = evaluated.find((x) => x.trajectory.run_id === Number(m.run_id));
    const skills = skillFingerprint(e?.skills ?? []);
    return {
      run_id: Number(m.run_id),
      variant: `${label(m.variant)}${skills ? ` · ${skills}` : ""}`,
      status: e?.status ?? "PENDING",
      finished: FINISHED.includes(e?.status ?? ""),
      evaluated: e,
    };
  });
  const finished = runs.filter((r) => r.finished && r.evaluated);
  const tasks = finished.map((r) => ({ ...r.evaluated!, variant: r.variant }));
  return {
    ...row,
    id: Number(row.id),
    basis: "comparison" as const,
    complete: runs.length > 0 && finished.length === runs.length,
    runs: runs.map((r) => ({
      run_id: r.run_id,
      variant: r.variant,
      status: r.status,
      verdict: r.finished ? (r.evaluated?.trajectory.verdict ?? null) : null,
      findings: r.finished ? (r.evaluated?.trajectory.findings ?? []) : [],
    })),
    /** Only finished runs are scored; an unfinished configuration is listed above, never counted as a failure. */
    rows: scorecard(tasks),
    skill_differences: skillDifferences(tasks),
    limitations: [
      "One task, one run per configuration: a difference here is an observation about this task, not a rate.",
      "These runs are not graded: success means the run completed with a clean trajectory. Regression and false-positive rates need a benchmark suite.",
      ...(finished.length < runs.length
        ? [`${runs.length - finished.length} run(s) have not finished and are not scored yet.`]
        : []),
    ],
  };
}

export async function workItemComparisons(workItemId: number) {
  const rows = await q<{ id: number }>(
    pool,
    "SELECT id FROM run_comparisons WHERE work_item_id = $1 ORDER BY id DESC LIMIT 20",
    [workItemId],
  );
  return Promise.all(rows.map((r) => runComparison(Number(r.id))));
}

export const comparisonWorkItem = (id: number) =>
  one<{ work_item_id: number }>(pool, "SELECT work_item_id FROM run_comparisons WHERE id = $1", [
    id,
  ]);
