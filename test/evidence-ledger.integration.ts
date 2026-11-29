import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { pool, q, one } from "../src/db/pool.ts";
import { migrate } from "../src/db/migrate.ts";
import { config } from "../src/config.ts";
import { createUser } from "../src/auth/users.ts";
import { definitions } from "../src/workflow/definitions.ts";
import { startRun } from "../src/workflow/engine.ts";
import { adjudicate, ledgerEntry, listLedger } from "../src/evidence/ledgerStore.ts";

const COMMIT = "a".repeat(40);
let owner = 0;
let other = 0;
let codeId = 0;
let bugId = 0;

before(async () => {
  await migrate();
  owner = Number(
    (await createUser({ username: "ledger-owner", password: "ledger-password-1", role: "dev" })).id,
  );
  other = Number(
    (await createUser({ username: "ledger-other", password: "ledger-password-1", role: "dev" })).id,
  );
  await definitions.create({
    key: "ledger-flow",
    spec: {
      name: "ledger-flow",
      steps: [{ key: "assess", type: "agent", config: { instructions: "x" } }],
    },
  });
  const run = await startRun({ definitionKey: "ledger-flow", ownerId: owner, start: false });
  await q(pool, "UPDATE workflow_runs SET source_revisions = $2 WHERE id = $1", [
    run.id,
    JSON.stringify({ "oms-api": { commit: COMMIT, pinned_at: new Date().toISOString() } }),
  ]);
  const step = (await one<{ id: number }>(
    pool,
    "SELECT id FROM workflow_steps WHERE run_id = $1 AND key = 'assess'",
    [run.id],
  ))!;
  const attempt = (await one<{ id: number }>(
    pool,
    `INSERT INTO workflow_step_attempts (run_id, step_id, number, generation, status, agent_provider, agent_model, output)
     VALUES ($1, $2, 1, 1, 'COMPLETED', 'claude', 'opus', '{"findings":[]}') RETURNING id`,
    [run.id, step.id],
  ))!;
  const call = (await one<{ id: number }>(
    pool,
    `INSERT INTO agent_context_tool_calls (attempt_id, run_id, step_id, owner_id, worker_instance, tool, read_only, status, duration_ms, input_hash, evidence)
     VALUES ($1, $2, $3, $4, $5, 'platform.search_code', true, 'ok', 12, 'h', '{"file":"app/usecases/orders.go"}') RETURNING id`,
    [attempt.id, run.id, step.id, owner, config.instanceId],
  ))!;
  codeId = Number(
    (await one<{ id: number }>(
      pool,
      `INSERT INTO code_findings (owner_id, fingerprint, repo, kind, severity, title, file, line, code_evidence,
                                  first_seen_at, last_seen_at, first_scan_run_id, last_scan_run_id)
       VALUES ($1, 'fp-n1', 'oms-api', 'performance', 'high', 'N+1 query in OMS order listing', 'app/usecases/orders.go', 120,
               $2, now(), now(), $3, $3) RETURNING id`,
      [owner, JSON.stringify({ status: "verified", calls: [call.id] }), run.id],
    ))!.id,
  );
  const hunt = (await one<{ id: number }>(
    pool,
    `INSERT INTO bug_hunts (fingerprint, run_id, requested_by, repositories, scope_key)
     VALUES ('0123456789abcdef0123', $1, $2, '{oms-api}', 'k') RETURNING id`,
    [run.id, owner],
  ))!;
  bugId = Number(
    (await one<{ id: number }>(
      pool,
      `INSERT INTO bug_hunt_findings (hunt_id, candidate_id, dedupe_key, repository, commit, file_path, function, line_start, line_end,
              category, file_blob, bug_verification_status, incident_causality_status, basis, finding, hunter_attempt_id,
              verification_step_id, verification_attempt_id)
       VALUES ($1, 'C1', 'd', 'oms-api', $2, 'app/stock/counter.go', 'Add', 40, 58, 'concurrency', 'blob', 'CONFIRMED', 'PROBABLE',
               'independent verifier CONFIRMED and the platform''s isolated reproduction test failed as claimed',
               $3, $4, $5, $4) RETURNING id`,
      [
        hunt.id,
        COMMIT,
        JSON.stringify({
          title: "Race on the stock counter",
          confidence: 0.9,
          reproduction: { outcome: "reproduced" },
        }),
        attempt.id,
        step.id,
      ],
    ))!.id,
  );
});
after(() => pool.end());

test("the ledger traces each finding to its commit, lines, agent and recorded tool calls, and keeps owners apart", async () => {
  const ledger = await listLedger(owner);
  assert.deepEqual(ledger.entries.map((e) => e.id).sort(), [`bug-${bugId}`, `code-${codeId}`]);
  const code = ledger.entries.find((e) => e.source === "code_scan")!;
  assert.equal(code.status, "observed");
  assert.deepEqual(
    [
      code.repository,
      code.commit,
      code.file,
      code.line_start,
      code.agent?.provider,
      code.agent?.model,
    ],
    ["oms-api", COMMIT, "app/usecases/orders.go", 120, "claude", "opus"],
  );
  assert.deepEqual(code.tool_calls, [{ tool: "platform.search_code", calls: 1 }]);
  assert.deepEqual(code.not_checked, ["reproduction", "independent_verification", "confirmation"]);
  const bug = ledger.entries.find((e) => e.source === "bug_hunt")!;
  assert.equal(bug.status, "verified");
  assert.deepEqual(
    [bug.commit, bug.line_start, bug.line_end, bug.confidence],
    [COMMIT, 40, 58, 0.9],
  );
  assert.deepEqual(bug.confirmation, {
    kind: "reproduction",
    ref: "isolated test",
    outcome: "reproduced",
  });
  assert.deepEqual(ledger.summary.by_status, {
    observed: 1,
    reproduced: 0,
    verified: 1,
    rejected: 0,
    inconclusive: 0,
  });
  assert.equal(ledger.summary.not_checked.reproduction, 1, "one finding was never reproduced");
  // Filters narrow the list, not the summary; another user sees nothing and cannot open an entry by id.
  assert.equal((await listLedger(owner, { status: "verified" })).entries.length, 1);
  assert.equal((await listLedger(owner, { status: "verified" })).summary.total, 2);
  assert.equal((await listLedger(other)).entries.length, 0);
  await assert.rejects(ledgerEntry(`code-${codeId}`, other), /not found/);
  assert.equal((await listLedger(null)).entries.length, 2, "support view");
});

test("a person's decision is recorded with its reason and history, and is append-only", async () => {
  const id = `bug-${bugId}`;
  await assert.rejects(adjudicate(id, owner, "rejected", "no"), /say why/);
  await assert.rejects(adjudicate(id, other, "rejected", "not my finding at all"), /not found/);
  await assert.rejects(
    adjudicate(id, owner, "reinstated", "nothing to take back"),
    /only an entry a person rejected/,
  );
  const rejected = await adjudicate(id, owner, "rejected", "the counter is guarded by the caller");
  assert.equal(rejected.status, "rejected");
  assert.equal(rejected.adjudications[0].by, "ledger-owner");
  await assert.rejects(
    adjudicate(id, owner, "rejected", "again, for no reason"),
    /already rejected/,
  );
  const back = await adjudicate(id, owner, "reinstated", "the guard is not on this path");
  assert.equal(back.status, "verified", "back to what the evidence supports");
  assert.deepEqual(
    back.adjudications.map((a) => a.decision),
    ["reinstated", "rejected"],
  );
  await assert.rejects(q(pool, "DELETE FROM ledger_adjudications"), /append-only/);
});
