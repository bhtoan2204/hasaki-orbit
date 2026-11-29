import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { pool, q, one } from "../src/db/pool.ts";
import { migrate } from "../src/db/migrate.ts";
import { createUser } from "../src/auth/users.ts";
import { execution } from "../src/auth/execution.ts";
import {
  CLAUDE_TOKEN_KIND,
  ClaudeNotConnectedError,
  claudeAuth,
  claudeEnvironment,
  claudeStatus,
  setClaudeFixtureLoginForTests,
  clearClaudeToken,
  setClaudeToken,
} from "../src/agent/claudeAuth.ts";
import { accountUsage, noteClaudeRateLimit } from "../src/agent/claudeUsage.ts";
import { probePreflightCapability } from "../src/agent/providerProbes.ts";

const TOKEN_A = "sk-ant-oat01-" + "a".repeat(48);
let alice: number;
let bob: number;

before(async () => {
  await migrate();
  alice = Number(
    (await createUser({ username: "claude-alice", password: "Alice-password-123", role: "admin" }))
      .id,
  );
  bob = Number(
    (await createUser({ username: "claude-bob", password: "Bob-password-12345", role: "member" }))
      .id,
  );
  // The suites' fake-CLI login is off here: this file checks what a real installation does.
  setClaudeFixtureLoginForTests(false);
});
after(async () => {
  setClaudeFixtureLoginForTests(true);
  await pool.end();
});

const as = <T>(userId: number, fn: () => Promise<T>) => execution.run({ userId, kind: "user" }, fn);

test("a connected token is stored encrypted and never returned by the status", async () => {
  const status = await setClaudeToken(alice, TOKEN_A);
  assert.equal(status.personal, true);
  assert.equal(status.source, "user");
  assert.doesNotMatch(JSON.stringify(status), /sk-ant|aaaa/);
  const row = await one<{ ciphertext: string }>(
    pool,
    "SELECT ciphertext FROM user_secrets WHERE user_id = $1 AND kind = $2",
    [alice, CLAUDE_TOKEN_KIND],
  );
  assert.ok(row && !row.ciphertext.includes(TOKEN_A));
  await assert.rejects(setClaudeToken(bob, "sk-ant-api03-" + "k".repeat(40)), /API key/);
});

test("each user's Claude work runs on their own token; a user without one is refused, with no fallback", async () => {
  process.env.CLAUDE_CODE_OAUTH_TOKEN = "sk-ant-oat01-" + "w".repeat(48);
  try {
    const own = await as(alice, () => claudeEnvironment(process.env));
    assert.equal(own.env.CLAUDE_CODE_OAUTH_TOKEN, TOKEN_A);
    assert.deepEqual(await as(bob, () => claudeAuth()), { source: "none" });
    await assert.rejects(
      as(bob, () => claudeEnvironment(process.env)),
      ClaudeNotConnectedError,
    );
    // Work with no owner has no login either.
    await assert.rejects(claudeEnvironment(process.env), ClaudeNotConnectedError);
    const ready = await as(bob, () =>
      probePreflightCapability("claude", { model: "", effort: "" }),
    );
    assert.equal(ready.ok, false);
    assert.match(ready.error ?? "", /not connected/i);
    assert.equal(
      (await as(alice, () => probePreflightCapability("claude", { model: "", effort: "" }))).ok,
      true,
    );
  } finally {
    delete process.env.CLAUDE_CODE_OAUTH_TOKEN;
  }
});

test("there is no shared login: the server's own Claude account is never offered, whatever its environment holds", async () => {
  process.env.CLAUDE_CODE_OAUTH_TOKEN = "sk-ant-oat01-" + "w".repeat(48);
  try {
    assert.deepEqual(await as(bob, () => claudeAuth()), { source: "none" });
    const status = await claudeStatus(bob);
    assert.deepEqual([status.configured, status.personal, status.source], [false, false, "none"]);
    assert.equal((await as(alice, () => claudeAuth())).source, "user");
  } finally {
    delete process.env.CLAUDE_CODE_OAUTH_TOKEN;
  }
});

test("usage is the caller's own; limits come from their own Claude login; an administrator can see everyone", async () => {
  await q(pool, `INSERT INTO chat_conversations (owner_id, title) VALUES ($1, 'a'), ($2, 'b')`, [
    alice,
    bob,
  ]);
  const conversations = await q<{ id: number; owner_id: number }>(
    pool,
    "SELECT id, owner_id FROM chat_conversations WHERE owner_id = ANY($1::bigint[])",
    [[alice, bob]],
  );
  for (const c of conversations)
    await q(
      pool,
      `INSERT INTO chat_turns (conversation_id, owner_id, client_message_id, status, mode, provider, model, metrics)
       VALUES ($1, $2, 'm1', 'completed', 'ask', 'claude', 'claude-sonnet-5-5', $3)`,
      [
        c.id,
        c.owner_id,
        JSON.stringify({
          completions: 1,
          input_tokens: Number(c.owner_id) === alice ? 100 : 7,
          output_tokens: 20,
          cost_usd: Number(c.owner_id) === alice ? 0.5 : null,
        }),
      ],
    );
  noteClaudeRateLimit(
    { source: "user", userId: alice, token: TOKEN_A },
    {
      status: "allowed_warning",
      rateLimitType: "five_hour",
      utilization: 0.82,
      resetsAt: 1_900_000_000,
    },
  );
  noteClaudeRateLimit({ source: "fixture" }, { status: "rejected", rateLimitType: "seven_day" });
  for (let i = 0; i < 50; i++) {
    if (await one(pool, "SELECT 1 FROM claude_rate_limits WHERE user_id = $1", [alice])) break;
    await new Promise((r) => setTimeout(r, 20));
  }

  const mine = await accountUsage({ ownerId: alice, all: false }, { days: 7 });
  assert.equal(mine.summary.invocations, 1);
  assert.equal(mine.summary.input_tokens, 100);
  assert.equal(mine.summary.reported_cost_usd, 0.5);
  assert.equal(mine.by_model[0].dimension, "claude · claude-sonnet-5-5");
  assert.equal(mine.by_source[0].dimension, "chat");
  assert.deepEqual(mine.by_user, []);
  assert.equal(mine.trend.length, 1);
  assert.equal(mine.limits.length, 1);
  assert.equal(mine.limits[0].limit_type, "five_hour");
  assert.equal(mine.limits[0].utilization, 0.82);

  const bobs = await accountUsage({ ownerId: bob, all: false }, { days: 7 });
  assert.equal(bobs.summary.input_tokens, 7);
  assert.equal(bobs.summary.reported_cost_usd, null, "an unreported cost is unknown, not zero");
  assert.deepEqual(bobs.limits, []);

  const all = await accountUsage(
    { ownerId: alice, all: true },
    { days: 7, timezone: "not/a-zone" },
  );
  assert.equal(all.summary.input_tokens, 107);
  assert.equal(all.filters.timezone, "Asia/Ho_Chi_Minh");
  assert.deepEqual(all.by_user.map((u) => u.dimension).sort(), ["claude-alice", "claude-bob"]);
});

test("disconnecting removes the token", async () => {
  const status = await clearClaudeToken(alice);
  assert.equal(status.personal, false);
  assert.deepEqual(await as(alice, () => claudeAuth()), { source: "none" });
});
