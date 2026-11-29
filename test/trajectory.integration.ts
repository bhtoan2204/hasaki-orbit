import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { pool, q, one } from "../src/db/pool.ts";
import { migrate } from "../src/db/migrate.ts";
import { createUser } from "../src/auth/users.ts";
import { definitions } from "../src/workflow/definitions.ts";
import { startRun } from "../src/workflow/engine.ts";
import { workItems } from "../src/workitems/service.ts";
import { runTrajectory, windowScorecard, workItemScorecard } from "../src/eval/trajectoryStore.ts";

let owner = 0;
let other = 0;
let workItem = 0;
before(async () => {
  await migrate();
  owner = Number(
    (await createUser({ username: "traj-owner", password: "traj-password-1", role: "dev" })).id,
  );
  other = Number(
    (await createUser({ username: "traj-other", password: "traj-password-1", role: "dev" })).id,
  );
  await definitions.create({
    key: "traj-flow",
    spec: {
      name: "traj-flow",
      steps: [
        { key: "implement", type: "coding_agent", config: { instructions: "do it" } },
        { key: "test", type: "command", depends_on: ["implement"], config: { command: "true" } },
        { key: "pr", type: "git_pull_request", depends_on: ["test"], config: {} },
      ],
    },
  });
  workItem = Number(
    (await workItems.createManual({ title: "Trajectory task", code: "TRAJ-1", ownerId: owner })).id,
  );
});
after(() => pool.end());

/** A finished run written straight into the tables: what the engine would have left behind. */
async function finishedRun(o: {
  model: string;
  verified: boolean | null;
  testStatus: "COMPLETED" | "SKIPPED";
  cost: number | null;
  duplicates: number;
}) {
  const run = await startRun({
    definitionKey: "traj-flow",
    ownerId: owner,
    workItemId: workItem,
    start: false,
  });
  await q(pool, "UPDATE workflow_runs SET status = 'COMPLETED' WHERE id = $1", [run.id]);
  await q(pool, "DELETE FROM workflow_jobs WHERE run_id = $1", [run.id]);
  await q(
    pool,
    `UPDATE workflow_steps SET status = CASE WHEN key = 'test' THEN $2 ELSE 'COMPLETED' END,
            output = CASE WHEN key = 'test' AND $2 = 'SKIPPED' THEN '{"skipped":true,"reason":"skipped by user"}'::jsonb END,
            finished_at = now() - interval '1 hour'
      WHERE run_id = $1`,
    [run.id, o.testStatus],
  );
  const implement = await one<{ id: number }>(
    pool,
    "SELECT id FROM workflow_steps WHERE run_id = $1 AND key = 'implement'",
    [run.id],
  );
  await q(
    pool,
    `INSERT INTO workflow_step_attempts (run_id, step_id, number, generation, status, agent_provider, agent_model, metrics)
     VALUES ($1, $2, 1, 1, 'COMPLETED', 'claude', $3, $4)`,
    [
      run.id,
      implement!.id,
      o.model,
      JSON.stringify({
        cost_usd: o.cost,
        tool_calls: { Read: 6, Edit: 4 },
        tool_errors: 0,
        denied: [],
        tool_repeats: { duplicate_calls: o.duplicates },
        ...(o.verified == null ? {} : { verification: { passed: o.verified } }),
      }),
    ],
  );
  const pr = await one<{ id: number }>(
    pool,
    "SELECT id FROM workflow_steps WHERE run_id = $1 AND key = 'pr'",
    [run.id],
  );
  await q(
    pool,
    `INSERT INTO pull_requests (repo, source_branch, target_branch, url, title, created, run_id, step_id, work_item_id)
     VALUES ('traj-repo', 'branch-' || $2::text, 'main', $1, 'PR', true, $2::bigint, $3, $4)`,
    [`https://example.invalid/pr/${run.id}`, run.id, pr!.id, workItem],
  );
  return Number(run.id);
}

test("the same work item under two models: the trace tells them apart even though both produced a pull request", async () => {
  const good = await finishedRun({
    model: "opus",
    verified: true,
    testStatus: "COMPLETED",
    cost: 4,
    duplicates: 0,
  });
  const shortcut = await finishedRun({
    model: "sonnet",
    verified: true,
    testStatus: "SKIPPED",
    cost: 1,
    duplicates: 5,
  });
  const unverified = await finishedRun({
    model: "sonnet",
    verified: null,
    testStatus: "COMPLETED",
    cost: null,
    duplicates: 0,
  });

  const clean = await runTrajectory(good);
  assert.equal(clean.verdict, "clean");
  assert.match(clean.variant, /^claude \/ opus · traj-flow v1$/);
  assert.deepEqual(clean.checked, {
    coding_steps: 1,
    test_steps: 1,
    review_steps: 0,
    pull_requests: 1,
  });

  const skipped = await runTrajectory(shortcut);
  assert.equal(skipped.verdict, "violations");
  assert.deepEqual(
    skipped.findings.map((f) => [f.check, f.step]),
    [["tests_skipped", "test"]],
  );
  assert.deepEqual(
    (await runTrajectory(unverified)).findings.map((f) => f.check),
    ["code_without_verification"],
  );

  const card = await workItemScorecard(workItem);
  const opus = card.rows.find((r) => r.variant.includes("opus"))!;
  const sonnet = card.rows.find((r) => r.variant.includes("sonnet"))!;
  assert.deepEqual(opus.task_success_rate, { value: 1, numerator: 1, denominator: 1 });
  assert.equal(opus.cost_per_successful_task, 4);
  assert.equal(opus.cost_complete, true);
  // Both sonnet runs ended COMPLETED with a pull request; neither counts as a success.
  assert.deepEqual(sonnet.task_success_rate, { value: 0, numerator: 0, denominator: 2 });
  assert.deepEqual(sonnet.trajectory_violation_rate, { value: 1, numerator: 2, denominator: 2 });
  assert.deepEqual(sonnet.verification_pass_rate, { value: 0.5, numerator: 1, denominator: 2 });
  assert.deepEqual(sonnet.tool_efficiency, { value: 0.75, numerator: 15, denominator: 20 });
  assert.equal(sonnet.cost_per_successful_task, null, "no successful task to divide by");
  assert.equal(sonnet.cost_complete, false, "one run reported no cost");
  assert.equal(sonnet.regression_rate.value, null, "ordinary runs are not graded");
  assert.equal(card.runs.length, 3);
  assert.ok(card.limitations.some((l) => /not graded/.test(l)));

  // The period view is per owner: someone else sees none of these runs.
  assert.equal((await windowScorecard({ ownerId: owner, days: 7, workflow: "traj-flow" })).runs, 3);
  assert.equal((await windowScorecard({ ownerId: other, days: 7, workflow: "traj-flow" })).runs, 0);
  await assert.rejects(runTrajectory(999_999_999), /not found/);
});
