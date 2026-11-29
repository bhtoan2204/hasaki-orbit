import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { config } from "../src/config.ts";
import { pool, q } from "../src/db/pool.ts";
import { migrate } from "../src/db/migrate.ts";
import { createUser, setActive } from "../src/auth/users.ts";
import { HttpError } from "../src/http/error.ts";
import {
  CONFIRMATION_REQUIRED,
  confirmPassword,
  recentlyAuthenticated,
  requireRecentAuth,
} from "../src/auth/reauth.ts";
import { agingEnabled, agingSettings } from "../src/knowledge/aging.ts";
import {
  clearOperatorSettings,
  loadOperatorSettings,
  operatorHistory,
  resetOperatorForTests,
  saveOperatorSettings,
} from "../src/platform/operatorSettings.ts";
import { SENSITIVE_KEYS } from "../src/platform/operatorPolicy.ts";
import { loadAgentConfiguration } from "../src/agent/configurationStore.ts";
import {
  loadNotifyWebhook,
  notifyWebhookStatus,
  setNotifyWebhook,
} from "../src/platform/notifyWebhook.ts";

const PASSWORD = "Policy-admin-12345";
let admin: { id: number; username: string; role: "admin"; active: boolean };
const startup = {
  argocd: config.argocd.baseUrl,
  ttl: config.sharedResults.ttl.bugHuntDays,
  webhook: config.notifyWebhook,
};

before(async () => {
  await migrate();
  const u = await createUser({ username: "policy-admin", password: PASSWORD, role: "admin" });
  admin = { id: Number(u.id), username: u.username, role: "admin", active: true };
  await q(
    pool,
    "INSERT INTO sessions (user_id, token_hash, csrf_token, expires_at) VALUES ($1, 'h', 'c', now() + interval '1 hour')",
    [admin.id],
  );
  resetOperatorForTests();
  await loadOperatorSettings();
});
after(async () => {
  resetOperatorForTests();
  config.notifyWebhook = startup.webhook;
  await pool.end();
});

test("policy groups are validated, applied at once, and return to the startup value when cleared", async () => {
  const view = await saveOperatorSettings(
    {
      sharedResults: { prodErrors: true, bugHuntDays: 7 },
      memoryAging: { enabled: false, dormantDays: 45, purgeDays: 0 },
      retention: { traceMinLevel: "WARN", traceDebugDays: 3, prodSlowThresholdMs: 2500 },
      endpoints: {
        argocd: "https://argocd.internal.test",
        productionDomains: ["Shop.Example.com"],
      },
    },
    admin.id,
  );
  assert.equal(config.sharedResults.prodErrors, true);
  assert.equal(config.sharedResults.ttl.bugHuntDays, 7);
  assert.equal(agingEnabled(), false);
  assert.equal(agingSettings().thresholds.dormantDays, 45);
  assert.equal(agingSettings().thresholds.purgeDays, 0);
  assert.equal(
    agingSettings().thresholds.disuseDays,
    120,
    "an unsaved threshold keeps its default",
  );
  assert.equal(config.trace.minLevel, "WARN");
  assert.equal(config.trace.debugRetentionDays, "3");
  assert.equal(config.prodErrors.slowThresholdMs, 2500);
  assert.equal(config.argocd.baseUrl, "https://argocd.internal.test");
  assert.deepEqual(config.qcHttp.productionDomains, ["shop.example.com"]);
  assert.equal(view.effective.memoryAging.dormantDays, 45);
  assert.equal(view.effective.endpoints.argocd, "https://argocd.internal.test");

  for (const bad of [
    { endpoints: { vault: "ftp://vault" } },
    { endpoints: { argocd: "javascript:alert(1)" } },
    { sharedResults: { maxAttempts: 0 } },
    { memoryAging: { dormantDays: 1.5 } },
    { retention: { traceMinLevel: "TRACE" } },
    { endpoints: { productionDomains: ["https://x/y"] } },
  ])
    await assert.rejects(saveOperatorSettings(bad, admin.id), HttpError, JSON.stringify(bad));
  assert.equal(
    config.argocd.baseUrl,
    "https://argocd.internal.test",
    "a refused save changes nothing",
  );

  await clearOperatorSettings(admin.id);
  assert.equal(config.argocd.baseUrl, startup.argocd);
  assert.equal(config.sharedResults.ttl.bugHuntDays, startup.ttl);
  assert.equal(agingSettings().thresholds.dormantDays, 60);
});

test("sensitive changes need the password again; a guard that refuses leaves no version behind", async () => {
  assert.ok((SENSITIVE_KEYS as readonly string[]).includes("endpoints"));
  const guard = async (keys: string[]) => {
    if (keys.some((k) => (SENSITIVE_KEYS as readonly string[]).includes(k)))
      await requireRecentAuth(admin);
  };
  // The session's password confirmation is older than the window.
  await q(pool, "UPDATE sessions SET reauthenticated_at = now() - interval '11 minutes'");
  assert.equal(await recentlyAuthenticated(admin.id), false);
  const versions = (await operatorHistory()).length;
  await assert.rejects(
    saveOperatorSettings({ endpoints: { vault: "https://vault.internal.test" } }, admin.id, guard),
    (e: HttpError) => e.status === CONFIRMATION_REQUIRED,
  );
  assert.equal((await operatorHistory()).length, versions);
  assert.notEqual(config.vault.baseUrl, "https://vault.internal.test");
  // An ordinary threshold does not ask.
  await saveOperatorSettings({ retention: { traceDebugDays: 5 } }, admin.id, guard);

  await assert.rejects(
    confirmPassword(admin, "wrong-password"),
    (e: HttpError) => e.status === 403,
  );
  assert.equal(await recentlyAuthenticated(admin.id), false);
  await confirmPassword(admin, PASSWORD);
  assert.equal(await recentlyAuthenticated(admin.id), true);
  await saveOperatorSettings(
    { retention: { traceDebugDays: 5 }, endpoints: { vault: "https://vault.internal.test" } },
    admin.id,
    guard,
  );
  assert.equal(config.vault.baseUrl, "https://vault.internal.test");

  for (let i = 0; i < 5; i++) await confirmPassword(admin, "nope").catch(() => {});
  await assert.rejects(confirmPassword(admin, PASSWORD), (e: HttpError) => e.status === 429);
  await clearOperatorSettings(admin.id);
});

test("the notification webhook is a write-only secret; removing it restores the environment's", async () => {
  await loadNotifyWebhook();
  await assert.rejects(setNotifyWebhook("http://hooks.example.test/x"), /https/);
  const url = "https://hooks.example.test/services/T000/B000/secret-part";
  assert.deepEqual(await setNotifyWebhook(url), { configured: true });
  assert.equal(config.notifyWebhook, url);
  assert.doesNotMatch(JSON.stringify(notifyWebhookStatus()), /secret-part/);
  const stored = await q<{ ciphertext: string }>(
    pool,
    "SELECT ciphertext FROM shared_secrets WHERE kind = 'notify_webhook'",
  );
  assert.ok(stored[0] && !stored[0].ciphertext.includes("secret-part"));
  await setNotifyWebhook("");
  assert.equal(config.notifyWebhook, startup.webhook);
});

test("the last active administrator cannot be deactivated, by anyone", async () => {
  const other = await createUser({
    username: "policy-admin-2",
    password: "Policy-admin-2-123",
    role: "admin",
  });
  const admins = await q<{ id: number }>(
    pool,
    "SELECT id FROM users WHERE role = 'admin' AND active ORDER BY id",
  );
  // Deactivate every administrator but the last one: allowed. The last one: refused.
  for (const a of admins.slice(0, -1)) await setActive(Number(a.id), false);
  const last = Number(admins.at(-1)!.id);
  await assert.rejects(setActive(last, false), /last active administrator/);
  const still = await q<{ active: boolean }>(pool, "SELECT active FROM users WHERE id = $1", [
    last,
  ]);
  assert.equal(still[0].active, true);
  assert.ok(other.id);
});

test("providers cannot be switched off one save at a time until none is left, and a stored all-off document still loads", async () => {
  await loadAgentConfiguration();
  await saveOperatorSettings(
    { enabledProviders: { cursor: false, codex: false, copilot: false } },
    admin.id,
  );
  // Only Claude (the default) is still on: a save naming just that one used to pass the "not all four" check.
  await assert.rejects(
    saveOperatorSettings({ enabledProviders: { claude: false } }, admin.id),
    (e: unknown) => e instanceof HttpError && e.status === 400,
  );
  const kept = await loadAgentConfiguration();
  assert.equal(kept.providers.claude.enabled, true, "the refused save changed nothing");

  // A database that already holds the broken document (every provider off) must still be readable.
  const row = (
    await q<{ value: string }>(pool, "SELECT value FROM settings WHERE key = 'agent_configuration'")
  )[0];
  const stored = JSON.parse(row.value);
  for (const provider of Object.values(stored.providers) as Array<{ enabled: boolean }>)
    provider.enabled = false;
  await q(pool, "UPDATE settings SET value = $1 WHERE key = 'agent_configuration'", [
    JSON.stringify(stored),
  ]);
  const read = await loadAgentConfiguration();
  assert.equal(read.providers[read.default_provider].enabled, true);
  await q(pool, "UPDATE settings SET value = $1 WHERE key = 'agent_configuration'", [row.value]);
  await clearOperatorSettings(admin.id);
});
