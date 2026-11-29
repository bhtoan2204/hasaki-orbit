import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pool, q } from "../src/db/pool.ts";
import { migrate } from "../src/db/migrate.ts";
import { createUser } from "../src/auth/users.ts";
import { execution } from "../src/auth/execution.ts";
import { setClaudeFixtureLoginForTests } from "../src/agent/claudeAuth.ts";
import {
  ANTIGRAVITY_UNSUPPORTED,
  ProviderNotConnectedError,
  clearProviderCredential,
  parseProviderCredential,
  providerLogin,
  providerStatus,
  setProviderCredential,
  withProviderLogin,
} from "../src/agent/providerAuth.ts";
import { codexEnv } from "../src/agent/providers/codex/capabilities.ts";
import { copilotEnv, detectCopilotAuth } from "../src/agent/providers/copilot/capabilities.ts";
import { cursorEnv } from "../src/agent/providers/cursor/capabilities.ts";
import { probeHandoffReadiness, probePreflightCapability } from "../src/agent/providerProbes.ts";

const CURSOR_KEY = "key_" + "c".repeat(40);
const COPILOT_TOKEN = "github_pat_" + "p".repeat(40);
const codexAuth = (refresh: string) =>
  JSON.stringify({
    OPENAI_API_KEY: "sk-should-not-survive",
    tokens: { id_token: "i", access_token: "a", refresh_token: refresh, account_id: "acc" },
    last_refresh: "2026-11-01T00:00:00Z",
  });
let alice: number;
let bob: number;

before(async () => {
  await migrate();
  alice = Number(
    (await createUser({ username: "prov-alice", password: "Alice-password-123", role: "member" }))
      .id,
  );
  bob = Number(
    (await createUser({ username: "prov-bob", password: "Bob-password-12345", role: "member" })).id,
  );
  // The suites' fake-CLI login is off here: this file checks what a real installation does.
  setClaudeFixtureLoginForTests(false);
});
after(async () => {
  setClaudeFixtureLoginForTests(true);
  await pool.end();
});

const as = <T>(userId: number, fn: () => Promise<T>) => execution.run({ userId, kind: "user" }, fn);

test("only subscription credentials of the right shape are accepted", () => {
  assert.equal(parseProviderCredential("cursor", ` ${CURSOR_KEY}\n`), CURSOR_KEY);
  assert.throws(() => parseProviderCredential("cursor", "short"), /Cursor API key/);
  assert.equal(parseProviderCredential("copilot", COPILOT_TOKEN), COPILOT_TOKEN);
  assert.throws(() => parseProviderCredential("copilot", "ghp_" + "x".repeat(36)), /Classic/);
  assert.throws(
    () => parseProviderCredential("copilot", "hello-world-token-value-123"),
    /GitHub token/,
  );
  const stored = JSON.parse(parseProviderCredential("codex", codexAuth("r1")));
  assert.equal(
    stored.OPENAI_API_KEY,
    null,
    "an API key in auth.json is dropped: no per-token billing",
  );
  assert.equal(stored.tokens.refresh_token, "r1");
  assert.throws(() => parseProviderCredential("codex", "not json"), /auth\.json/);
  assert.throws(
    () => parseProviderCredential("codex", JSON.stringify({ OPENAI_API_KEY: "sk-x" })),
    /not a ChatGPT sign-in/,
  );
});

test("without their own credential nobody runs a provider, and the worker's logins are out of reach", async () => {
  process.env.CURSOR_API_KEY = "worker-cursor-key-" + "w".repeat(30);
  try {
    for (const provider of ["codex", "cursor", "copilot", "antigravity"] as const) {
      assert.equal((await as(bob, () => providerLogin(provider))).source, "none");
      await assert.rejects(
        as(bob, () => withProviderLogin(provider, async () => "ran")),
        ProviderNotConnectedError,
        provider,
      );
      const preflight = await as(bob, () =>
        probePreflightCapability(provider, { model: "", effort: "" }),
      );
      assert.equal(preflight.ok, false, provider);
      const ready = await as(bob, () => probeHandoffReadiness(provider, {}));
      assert.deepEqual([ready.ok, ready.quota], [false, "unknown"], provider);
      assert.match(
        ready.error ?? "",
        provider === "antigravity"
          ? /cannot be connected per user/
          : /not connected for this account/,
      );
    }
    // Even code that builds an environment outside a login gets nothing of the worker's.
    assert.equal(cursorEnv(process.env).CURSOR_API_KEY, undefined);
    assert.match(String(codexEnv(process.env).CODEX_HOME), /provider-homes\/none\/codex$/);
    assert.match(String(copilotEnv(process.env).COPILOT_HOME), /provider-homes\/none\/copilot$/);
    assert.equal(detectCopilotAuth(copilotEnv(process.env)).ok, false);
    assert.equal(new ProviderNotConnectedError("antigravity").message, ANTIGRAVITY_UNSUPPORTED);
  } finally {
    delete process.env.CURSOR_API_KEY;
  }
});

test("each user's process gets their own credential and nobody else's", async () => {
  const status = await setProviderCredential("cursor", alice, CURSOR_KEY);
  assert.deepEqual([status.personal, status.provider], [true, "cursor"]);
  assert.doesNotMatch(JSON.stringify(status), /key_c/);
  await setProviderCredential("copilot", alice, COPILOT_TOKEN);
  const rows = await q<{ kind: string; ciphertext: string }>(
    pool,
    "SELECT kind, ciphertext FROM user_secrets WHERE user_id = $1",
    [alice],
  );
  for (const r of rows)
    assert.ok(!r.ciphertext.includes(CURSOR_KEY) && !r.ciphertext.includes(COPILOT_TOKEN), r.kind);

  process.env.CURSOR_API_KEY = "worker-cursor-key-" + "w".repeat(30);
  try {
    await as(alice, () =>
      withProviderLogin("cursor", async () => {
        assert.equal(cursorEnv(process.env).CURSOR_API_KEY, CURSOR_KEY);
        // A login is for one provider: Cursor's scope gives Copilot nothing.
        assert.equal(copilotEnv(process.env).COPILOT_GITHUB_TOKEN, undefined);
      }),
    );
  } finally {
    delete process.env.CURSOR_API_KEY;
  }
  await as(alice, () =>
    withProviderLogin("copilot", async () => {
      const env = copilotEnv(process.env);
      assert.equal(env.COPILOT_GITHUB_TOKEN, COPILOT_TOKEN);
      assert.match(String(env.COPILOT_HOME), new RegExp(`provider-homes/user-${alice}/copilot$`));
      assert.equal(detectCopilotAuth(env).ok, true);
    }),
  );
  await assert.rejects(
    as(bob, () => withProviderLogin("cursor", async () => 1)),
    ProviderNotConnectedError,
  );
  assert.equal((await providerStatus("cursor", bob)).personal, false);
});

test("Codex gets a private home with the user's sign-in; its own token refresh there is kept", async () => {
  await setProviderCredential("codex", alice, codexAuth("r1"));
  const home = await as(alice, () =>
    withProviderLogin("codex", async () => String(codexEnv(process.env).CODEX_HOME)),
  );
  assert.match(home, new RegExp(`provider-homes/user-${alice}/codex$`));
  const file = join(home, "auth.json");
  assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.equal(JSON.parse(readFileSync(file, "utf8")).OPENAI_API_KEY, null);

  // Codex refreshed its tokens in place: the next run must not put the older saved copy back.
  writeFileSync(file, codexAuth("refreshed-by-codex"));
  await as(alice, () => withProviderLogin("codex", async () => codexEnv(process.env)));
  assert.equal(JSON.parse(readFileSync(file, "utf8")).tokens.refresh_token, "refreshed-by-codex");

  // A newly saved sign-in replaces it.
  await setProviderCredential("codex", alice, codexAuth("r2"));
  await as(alice, () => withProviderLogin("codex", async () => codexEnv(process.env)));
  assert.equal(JSON.parse(readFileSync(file, "utf8")).tokens.refresh_token, "r2");

  await clearProviderCredential("codex", alice);
  await assert.rejects(
    as(alice, () => withProviderLogin("codex", async () => 1)),
    ProviderNotConnectedError,
  );
});
