import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { config } from "../src/config.ts";
import { pool, q } from "../src/db/pool.ts";
import { migrate } from "../src/db/migrate.ts";
import { createUser } from "../src/auth/users.ts";
import {
  clearOperatorSettings,
  loadOperatorSettings,
  operatorHistory,
  resetOperatorForTests,
  rollbackOperatorSettings,
  saveOperatorSettings,
  startOperatorSettingsReload,
  stopOperatorSettingsReload,
} from "../src/platform/operatorSettings.ts";

let admin: number;
const startup = { lsp: config.lsp.enabled, codeAct: config.codeAct.enabled };

before(async () => {
  await migrate();
  admin = Number(
    (
      await createUser({
        username: "settings-admin",
        password: "Settings-admin-123",
        role: "admin",
      })
    ).id,
  );
  resetOperatorForTests();
  await loadOperatorSettings();
});
after(async () => {
  await stopOperatorSettingsReload();
  resetOperatorForTests();
  config.lsp.enabled = startup.lsp;
  config.codeAct.enabled = startup.codeAct;
  await pool.end();
});

const until = async (what: string, ok: () => boolean) => {
  for (let i = 0; i < 100 && !ok(); i++) await new Promise((r) => setTimeout(r, 30));
  assert.ok(ok(), what);
};

test("every save is a version with its author and what changed; feature switches apply at once", async () => {
  const first = await saveOperatorSettings({ features: { lsp: !startup.lsp } }, admin);
  assert.equal(first.change.version, 1);
  assert.deepEqual(first.change.changed.features, { from: null, to: { lsp: !startup.lsp } });
  assert.equal(config.lsp.enabled, !startup.lsp);
  assert.equal(first.effective.features.lsp, !startup.lsp);

  const second = await saveOperatorSettings(
    { features: { lsp: startup.lsp, codeAct: !startup.codeAct }, maxTurns: 77 },
    admin,
  );
  assert.equal(second.change.version, 2);
  assert.deepEqual(Object.keys(second.change.changed).sort(), ["features", "maxTurns"]);
  assert.equal(config.codeAct.enabled, !startup.codeAct);

  const history = await operatorHistory();
  assert.deepEqual(
    history.map((h) => [h.version, h.action, h.actor, h.current, h.changed.sort().join()]),
    [
      [2, "update", "settings-admin", true, "features,maxTurns"],
      [1, "update", "settings-admin", false, "features"],
    ],
  );
  await assert.rejects(saveOperatorSettings({ features: { nope: true } }, admin), /features/);
  assert.equal((await operatorHistory()).length, 2, "a refused save leaves no version");
});

test("rollback makes an earlier version current as a new version; restore-defaults is versioned too", async () => {
  const back = await rollbackOperatorSettings(1, admin);
  assert.equal(back.change.version, 3);
  assert.equal(config.lsp.enabled, !startup.lsp);
  assert.equal(
    config.codeAct.enabled,
    startup.codeAct,
    "a key the old version did not own is back to its default",
  );
  assert.equal(config.maxTurns === 77, false);
  const [latest] = await operatorHistory(1);
  assert.deepEqual([latest.version, latest.action, latest.note], [3, "rollback", "from version 1"]);
  await assert.rejects(rollbackOperatorSettings(99, admin), /not found/);

  const cleared = await clearOperatorSettings(admin);
  assert.equal(cleared.change.version, 4);
  assert.equal(config.lsp.enabled, startup.lsp);
  assert.deepEqual(
    (await operatorHistory()).map((h) => h.action),
    ["clear", "rollback", "update", "update"],
  );
  // History is append-only: the first version still holds what was saved then.
  const v1 = await q<{ value: string }>(
    pool,
    "SELECT value FROM settings_versions WHERE key = 'operator' AND version = 1",
  );
  assert.deepEqual(JSON.parse(v1[0].value), { features: { lsp: !startup.lsp } });
});

test("settings saved by another instance are applied here without a restart", async () => {
  startOperatorSettingsReload();
  // Let LISTEN become active before the other instance writes.
  await new Promise((r) => setTimeout(r, 300));
  // What another instance's save does to the database: this process only sees the notification.
  await q(pool, "UPDATE settings SET value = $1 WHERE key = 'operator'", [
    JSON.stringify({ features: { lsp: !startup.lsp, codeAct: !startup.codeAct } }),
  ]);
  await until(
    "the other instance's switches reached this process",
    () => config.lsp.enabled === !startup.lsp && config.codeAct.enabled === !startup.codeAct,
  );
  await q(pool, "UPDATE settings SET value = '' WHERE key = 'operator'");
  await until("and its restore-defaults too", () => config.lsp.enabled === startup.lsp);
});

test("the command line can list history and reset when the Settings page cannot be used", async () => {
  await stopOperatorSettingsReload();
  await saveOperatorSettings({ features: { lsp: !startup.lsp } }, admin);
  const cli = (...args: string[]) =>
    spawnSync(
      process.execPath,
      ["--disable-warning=ExperimentalWarning", "src/cli/settings.ts", ...args],
      { encoding: "utf8", env: process.env },
    );
  const history = cli("history");
  assert.equal(history.status, 0, history.stderr);
  assert.match(history.stdout, /^v\d+ \(current\)\t.*\tsettings-admin\tupdate\tfeatures$/m);
  const reset = cli("reset");
  assert.equal(reset.status, 0, reset.stderr);
  assert.match(reset.stdout, /reset to the startup values/);
  const [latest] = await operatorHistory(1);
  assert.deepEqual([latest.action, latest.actor], ["clear", null]);
  assert.equal(cli("nonsense").status, 2);
  await loadOperatorSettings();
  assert.equal(config.lsp.enabled, startup.lsp);
});

test("the effort derivation switch is an administrator setting: new agent configurations pick it up, clearing turns it off", async () => {
  const { loadAgentConfiguration } = await import("../src/agent/configurationStore.ts");
  try {
    assert.equal(config.agent.effortDerivation.enabled, false);
    const saved = await saveOperatorSettings({ features: { effortDerivation: true } }, admin);
    assert.equal(saved.effective.features.effortDerivation, true);
    assert.equal(config.agent.effortDerivation.enabled, true);
    assert.equal((await loadAgentConfiguration()).effort_derivation?.mode, "auto");
    await clearOperatorSettings(admin);
    assert.equal(config.agent.effortDerivation.enabled, false);
    assert.equal((await loadAgentConfiguration()).effort_derivation, undefined);
  } finally {
    await clearOperatorSettings(admin);
  }
});
