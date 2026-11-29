import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { pool, q, one } from "../src/db/pool.ts";
import { migrate } from "../src/db/migrate.ts";
import { createUser } from "../src/auth/users.ts";
import { definitions } from "../src/workflow/definitions.ts";
import { startRun } from "../src/workflow/engine.ts";
import { workItems } from "../src/workitems/service.ts";
import { runTrajectory, windowScorecard, workItemScorecard } from "../src/eval/trajectoryStore.ts";
import { createRunComparison, runComparison } from "../src/eval/runComparison.ts";
import { verdictGate } from "../src/workflow/executors/builtin.ts";
import { config } from "../src/config.ts";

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
interface Outcome {
  model: string;
  verified: boolean | null;
  testStatus: "COMPLETED" | "SKIPPED";
  cost: number | null;
  duplicates: number;
  skills?: Array<{ key: string; version: number }>;
}
async function finishedRun(o: Outcome) {
  const run = await startRun({
    definitionKey: "traj-flow",
    ownerId: owner,
    workItemId: workItem,
    start: false,
  });
  return finish(Number(run.id), o);
}

async function finish(runId: number, o: Outcome) {
  const run = { id: runId };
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
        skills: o.skills ?? [],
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

  // The fixture stored only attempt metrics, no platform-measured step output: nothing verifies the change.
  assert.equal(clean.verification?.verdict, "INCONCLUSIVE");
  assert.ok(clean.verification!.missing.some((m) => /no platform verification result/.test(m)));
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

test("run comparison: one real run per configuration on the same work item, each on its own branch, scored when finished", async () => {
  const request = {
    workflow: "traj-flow",
    start: false,
    variants: [
      { provider: "claude", reasoning_effort: "low" },
      { provider: "claude", reasoning_effort: "high" },
    ],
  };
  // Nothing is created for a request that cannot be a comparison.
  const before = await one<{ n: number }>(pool, "SELECT count(*)::int AS n FROM workflow_runs");
  await assert.rejects(
    createRunComparison(owner, workItem, { ...request, variants: [request.variants[0]] }),
    { status: 400 },
  );
  await assert.rejects(
    createRunComparison(owner, workItem, {
      ...request,
      variants: [request.variants[0], request.variants[0]],
    }),
    /must differ/,
  );
  await assert.rejects(
    createRunComparison(owner, workItem, {
      ...request,
      variants: [request.variants[0], { provider: "nope" }],
    }),
    /unknown provider/,
  );
  // Cursor has no effort control: the second configuration is refused, and the first run is not left behind.
  await assert.rejects(
    createRunComparison(owner, workItem, {
      ...request,
      variants: [request.variants[0], { provider: "cursor", reasoning_effort: "high" }],
    }),
    { status: 400 },
  );
  assert.equal(
    (
      await one<{ n: number }>(
        pool,
        "SELECT count(*)::int AS n FROM workflow_runs WHERE status NOT IN ('CANCELED')",
      )
    )?.n,
    before?.n,
  );
  assert.equal((await q(pool, "SELECT 1 FROM run_comparisons")).length, 0);

  const comparison = await createRunComparison(owner, workItem, request);
  assert.equal(comparison.complete, false);
  assert.deepEqual(
    comparison.runs.map((r) => [r.variant, r.status, r.verdict]),
    [
      ["claude / default model / low", "PENDING", null],
      ["claude / default model / high", "PENDING", null],
    ],
  );
  assert.deepEqual(comparison.rows, [], "unfinished runs are not scored as failures");
  assert.ok(comparison.limitations.some((l) => /2 run\(s\) have not finished/.test(l)));
  const rows = await q<{ id: number; branch: string; override: { reasoning_effort?: string } }>(
    pool,
    `SELECT r.id, r.branch, s.agent_override AS override
       FROM workflow_runs r JOIN workflow_steps s ON s.run_id = r.id AND s.key = 'implement'
      WHERE r.id = ANY($1) ORDER BY r.id`,
    [comparison.runs.map((r) => r.run_id)],
  );
  assert.equal(new Set(rows.map((r) => r.branch)).size, 2, "each configuration has its own branch");
  assert.ok(rows.every((r) => new RegExp(`-cmp${comparison.id}-[12]$`).test(r.branch)));
  assert.deepEqual(
    rows.map((r) => r.override.reasoning_effort),
    ["low", "high"],
  );

  // Both runs finish; one of them skipped its tests. Their skill sets differ by one version.
  await finish(comparison.runs[0].run_id, {
    model: "sonnet",
    verified: true,
    testStatus: "COMPLETED",
    cost: 2,
    duplicates: 0,
    skills: [
      { key: "skill.review", version: 3 },
      { key: "skill.tests", version: 1 },
    ],
  });
  await finish(comparison.runs[1].run_id, {
    model: "sonnet",
    verified: true,
    testStatus: "SKIPPED",
    cost: 5,
    duplicates: 2,
    skills: [
      { key: "skill.review", version: 4 },
      { key: "skill.tests", version: 1 },
    ],
  });
  const done = await runComparison(comparison.id);
  assert.equal(done.complete, true);
  assert.deepEqual(
    done.runs.map((r) => r.verdict),
    ["clean", "violations"],
  );
  const [low, high] = [
    done.rows.find((r) => r.variant.includes("/ low"))!,
    done.rows.find((r) => r.variant.includes("/ high"))!,
  ];
  assert.equal(low.task_success_rate.value, 1);
  assert.equal(low.cost_per_successful_task, 2);
  assert.equal(
    high.task_success_rate.value,
    0,
    "a pull request with skipped tests is not a success",
  );
  assert.match(low.variant, /· skills [0-9a-f]{6} \(2\)$/);
  assert.notEqual(low.variant.split("skills ")[1], high.variant.split("skills ")[1]);
  assert.deepEqual(
    done.skill_differences.map((d) => d.only_here),
    [["skill.review@3"], ["skill.review@4"]],
  );
});

test("a role that may not run a workflow cannot start a comparison of it either", async () => {
  const tester = Number(
    (await createUser({ username: "traj-tester", password: "traj-password-1", role: "tester" })).id,
  );
  const item = Number(
    (await workItems.createManual({ title: "Tester task", code: "TRAJ-2", ownerId: tester })).id,
  );
  await assert.rejects(
    createRunComparison(tester, item, {
      workflow: "traj-flow",
      start: false,
      variants: [
        { provider: "claude", reasoning_effort: "low" },
        { provider: "claude", reasoning_effort: "high" },
      ],
    }),
    /role \(tester\) may not run workflows that change code/,
  );
  assert.equal(
    (await q(pool, "SELECT 1 FROM run_comparisons WHERE work_item_id = $1", [item])).length,
    0,
  );
});

test("verdict gate: a pull request needs a VERIFIED verdict; an administrator can turn the gate off", async () => {
  const HEAD = "a".repeat(40);
  const runId = await finishedRun({
    model: "opus",
    verified: true,
    testStatus: "COMPLETED",
    cost: 1,
    duplicates: 0,
  });
  const steps = async () =>
    (
      await q<{ key: string; type: string; status: string; output: unknown }>(
        pool,
        "SELECT key, type, status, output FROM workflow_steps WHERE run_id = $1 ORDER BY position",
        [runId],
      )
    ).map((s) => ({ ...s, independent: s.key === "review" }));
  const publish = { "traj-repo": { head: HEAD, branchTip: HEAD, equivalent: [] } };
  const previous = config.verification.verdictGate;
  try {
    // The run completed and has a pull request step, but nothing the platform measured is stored.
    config.verification.verdictGate = true;
    const blocked = await verdictGate(runId, await steps(), publish);
    assert.equal(blocked.length, 1);
    assert.match(blocked[0], /verification verdict is INCONCLUSIVE, not VERIFIED/);
    assert.match(blocked[0], /no platform verification result/);
    assert.match(blocked[0], /Settings → Features/);
    config.verification.verdictGate = false;
    assert.deepEqual(
      await verdictGate(runId, await steps(), publish),
      [],
      "gate off: not consulted",
    );

    // The same run with what a real verification stores, and an independent PASS on that commit.
    config.verification.verdictGate = true;
    await q(pool, "UPDATE workflow_steps SET output = $2 WHERE run_id = $1 AND key = 'implement'", [
      runId,
      JSON.stringify({
        verification: {
          passed: true,
          last: [
            {
              repo: "traj-repo",
              status: "passed",
              passed: true,
              exit_code: 0,
              test_evidence: { executed: 7, skipped: 0, marker: true },
              tested_state: { head: HEAD, fingerprint: "f" },
              weakened: [],
              suspected: [],
              needs_review: false,
            },
          ],
        },
        tested_heads: { "traj-repo": HEAD },
      }),
    ]);
    await q(pool, "UPDATE workflow_steps SET output = $2 WHERE run_id = $1 AND key = 'test'", [
      runId,
      JSON.stringify({ passed: true }),
    ]);
    const withoutReview = await verdictGate(runId, await steps(), publish);
    assert.match(withoutReview[0], /verdict is PARTIAL.*no independent review/);
    const reviewed = [
      ...(await steps()),
      {
        key: "review",
        type: "agent",
        status: "COMPLETED",
        independent: true,
        // Judged before a rebase: the pre-publish gate established it is the same change as the pushed head.
        output: { verdict: "PASS", verified_heads: { "traj-repo": "b".repeat(40) } },
      },
    ];
    assert.match((await verdictGate(runId, reviewed, publish))[0], /judged another commit/);
    assert.deepEqual(
      await verdictGate(runId, reviewed, {
        "traj-repo": { head: HEAD, branchTip: HEAD, equivalent: ["b".repeat(40)] },
      }),
      [],
      "VERIFIED: the pull request may be opened",
    );
  } finally {
    config.verification.verdictGate = previous;
  }
});
