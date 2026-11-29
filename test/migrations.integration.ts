import { test, after } from "node:test";
import assert from "node:assert/strict";
import { pool } from "../src/db/pool.ts";
import { loadMigrations, migrate } from "../src/db/migrate.ts";

after(() => pool.end());

test("legacy data is backfilled into work items / pull requests, then 083 drops the legacy schema", async () => {
  const all = loadMigrations();
  // An existing install: only the legacy schema, with real rows.
  await migrate(pool, all.slice(0, 1));
  await pool.query(`INSERT INTO tasks (code, work_id, name, project, payload, status) VALUES
      ('TASK-1', 42, 'Fix stock', 'OMS', '{"code":"TASK-1","name":"Fix stock","note":"WMS timeout"}', 'review'),
      ('TASK-2', NULL, 'Manual one', '', '{"code":"TASK-2","name":"Manual one"}', 'idle')`);
  await pool.query(
    `INSERT INTO questions (task_code, question, answer) VALUES ('TASK-1', 'Retry how often?', '3 times')`,
  );
  await pool.query(
    `INSERT INTO events (task_code, kind, content) VALUES ('TASK-1', 'status', 'review')`,
  );
  await pool.query(`INSERT INTO prs (task_code, repo, branch, url, title, decisions) VALUES
      ('TASK-1', 'oms-api', 'TASK-1', 'https://bitbucket.org/example-tech/oms-api/pull-requests/7', 'fix(stock): retry', '[{"title":"a","detail":"b"}]')`);

  // Everything up to the retirement of the claim steps (118), then the state those steps used to wait for: a private
  // row with no owner, plain-text integration logins, the old team-wide Telegram bot.
  const before118 = all.filter((m) => m.version < 118);
  const applied = await migrate(pool, before118);
  await pool.query(
    "INSERT INTO users (username, password_hash, role) VALUES ('first-admin', 'x', 'admin'), ('second-admin', 'x', 'admin'), ('someone', 'x', 'member')",
  );
  const firstAdmin = (await pool.query("SELECT id FROM users WHERE username = 'first-admin'"))
    .rows[0].id;
  const owned = (
    await pool.query(
      "INSERT INTO work_items (code, source, title, owner_id) VALUES ('OWNED-1', 'manual', 'kept', (SELECT id FROM users WHERE username = 'someone')) RETURNING id, owner_id",
    )
  ).rows[0];
  await pool.query(
    "INSERT INTO settings (key, value) VALUES ('splunk_cookie', 'plain-old-cookie'), ('vault_token', ''), ('operator', '{}')",
  );
  await pool.query(
    "INSERT INTO shared_secrets (kind, ciphertext) VALUES ('telegram', 'c'), ('notify_webhook', 'c')",
  );
  // 119: settings that still select the removed Antigravity provider.
  await pool.query(
    "INSERT INTO settings (key, value) VALUES ('agent_configuration', $1) ON CONFLICT (key) DO UPDATE SET value = excluded.value",
    [
      JSON.stringify({
        version: 1,
        default_provider: "antigravity",
        providers: { claude: { enabled: true }, antigravity: { enabled: true } },
      }),
    ],
  );
  await pool.query("UPDATE settings SET value = $1 WHERE key = 'operator'", [
    JSON.stringify({
      defaultProvider: "antigravity",
      antigravity: { model: "gemini" },
      enabledProviders: { claude: true, antigravity: true },
      routing: { sensitiveProviders: ["claude", "antigravity"] },
      maxTurns: 40,
    }),
  ]);
  await pool.query(
    "INSERT INTO chat_conversations (owner_id, title, mode, provider, model) VALUES ($1, 'agy', 'ASK', 'antigravity', 'gemini'), ($1, 'cx', 'ASK', 'codex', 'gpt')",
    [firstAdmin],
  );
  applied.push(...(await migrate(pool, all)));
  assert.deepEqual(
    applied,
    all.slice(1).map((m) => m.name),
  );
  const unowned = await pool.query(
    "SELECT count(*)::int AS n FROM work_items WHERE owner_id IS NULL",
  );
  assert.equal(
    unowned.rows[0].n,
    0,
    "118: ownerless private rows go to the first active administrator",
  );
  assert.deepEqual(
    (await pool.query("SELECT DISTINCT owner_id FROM work_items WHERE code LIKE 'TASK-%'")).rows,
    [{ owner_id: firstAdmin }],
  );
  assert.deepEqual(
    (await pool.query("SELECT id, owner_id FROM work_items WHERE code = 'OWNED-1'")).rows[0],
    owned,
    "118: rows that have an owner are untouched",
  );
  assert.equal(
    (
      await pool.query(
        "SELECT detail->>'work_items' AS n FROM audit_log WHERE action = 'legacy.claim'",
      )
    ).rows[0].n,
    "2",
  );
  assert.deepEqual(
    (
      await pool.query(
        "SELECT key FROM settings WHERE key IN ('operator', 'splunk_cookie', 'vault_token', 'argocd_token', 'kafka_ui_cookie') ORDER BY key",
      )
    ).rows.map((r) => r.key),
    ["operator"],
    "118: unread plain-text integration logins are removed, other settings kept",
  );
  assert.deepEqual(
    (await pool.query("SELECT kind FROM shared_secrets ORDER BY kind")).rows.map((r) => r.kind),
    ["notify_webhook"],
  );

  const setting = async (key: string) =>
    JSON.parse(
      (await pool.query("SELECT value FROM settings WHERE key = $1", [key])).rows[0].value,
    );
  assert.deepEqual(await setting("agent_configuration"), {
    version: 1,
    default_provider: "claude",
    providers: { claude: { enabled: true } },
  });
  assert.deepEqual(await setting("operator"), {
    enabledProviders: { claude: true },
    routing: { sensitiveProviders: ["claude"] },
    maxTurns: 40,
  });
  assert.deepEqual(
    (
      await pool.query(
        "SELECT title, provider, model, provider_strategy FROM chat_conversations ORDER BY title",
      )
    ).rows,
    [
      { title: "agy", provider: null, model: null, provider_strategy: "auto" },
      { title: "cx", provider: "codex", model: "gpt", provider_strategy: "manual" },
    ],
    "119: only the chat that had the removed provider selected goes back to automatic",
  );

  const wi = (await pool.query("SELECT * FROM work_items WHERE code LIKE 'TASK-%' ORDER BY code"))
    .rows;
  assert.equal(wi.length, 2);
  assert.equal(wi[0].source, "hasaki_work");
  assert.equal(wi[0].external_id, "42");
  assert.equal(wi[0].description, "WMS timeout");
  assert.equal(wi[0].legacy_task_code, undefined);
  assert.equal(wi[1].source, "manual");

  const pr = (await pool.query("SELECT * FROM pull_requests")).rows;
  assert.equal(pr.length, 1);
  assert.equal(pr[0].work_item_id, wi[0].id);
  assert.equal(pr[0].target_branch, "release/prod");
  assert.equal(pr[0].created, true);
  assert.deepEqual(pr[0].decisions, [{ title: "a", detail: "b" }]);

  const { rows: gone } = await pool.query(
    "SELECT to_regclass(t)::text AS t FROM unnest(ARRAY['tasks', 'events', 'questions', 'prs']) AS t",
  );
  assert.deepEqual(
    gone.map((r) => r.t),
    [null, null, null, null],
  );
  await assert.rejects(
    pool.query(`INSERT INTO work_items (code, source, title) VALUES ('X-2', 'legacy', 't')`),
    /check constraint/,
  );
});

test("migrations are idempotent and refuse edited history", async () => {
  await migrate(pool);
  assert.deepEqual(await migrate(pool), []);
  const edited = loadMigrations().map((m, i) => (i === 1 ? { ...m, checksum: "tampered" } : m));
  await assert.rejects(migrate(pool, edited), /checksum mismatch/);
});

test("schema constraints reject invalid keys and statuses", async () => {
  await migrate(pool);
  await assert.rejects(
    pool.query(`INSERT INTO workflow_definitions (key, name) VALUES ('Bad Key', 'x')`),
    /check constraint/,
  );
  await assert.rejects(
    pool.query(`INSERT INTO work_items (code, source, title) VALUES ('X-1', 'email', 't')`),
    /check constraint/,
  );
});

test("060: existing Bitbucket/GitHub remotes still satisfy the constraint; GitLab accepts nested groups only in canonical form", async () => {
  await migrate(pool);
  const add = (name: string, provider: string, url: string) =>
    pool.query(`INSERT INTO repositories (name, provider, repository_url) VALUES ($1, $2, $3)`, [
      name,
      provider,
      url,
    ]);
  await add("m060-bb", "bitbucket", "https://bitbucket.org/acme/shop.git");
  await add("m060-gh", "github", "https://github.com/acme/shop.git");
  await add("m060-gl", "gitlab", "https://gitlab.com/acme/shop.git");
  await add(
    "m060-gl-nested",
    "gitlab",
    "https://gitlab.example.work/platform/backend/team/oms-api.git",
  );
  for (const bad of [
    "https://user:token@gitlab.com/acme/shop.git",
    "https://gitlab.com/shop.git",
    "https://gitlab.com/acme/../shop.git",
    "https://gitlab.com/Acme/shop.git",
    "https://gitlab.com/acme/shop",
    "http://gitlab.com/acme/shop.git",
  ])
    await assert.rejects(
      add(`m060-bad-${bad.length}-${Math.random()}`, "gitlab", bad),
      /check constraint/,
      bad,
    );
  // A GitHub URL still cannot be stored under the bitbucket provider (clauses are per provider).
  await assert.rejects(
    add("m060-mismatch", "bitbucket", "https://github.com/acme/other.git"),
    /check constraint/,
  );
  const { rows } = await pool.query(
    `SELECT delete_source_branch FROM repositories WHERE name = 'm060-gl-nested'`,
  );
  assert.equal(rows[0].delete_source_branch, false);
});
