/**
 * Operator settings from the command line, for when the Settings page cannot be used (a bad saved value, no admin
 * session). Needs DATABASE_URL like the server; every change is a new history version with no user as its author.
 *
 *   npm run settings -- history            saved versions, newest first
 *   npm run settings -- reset              back to the environment / default values (GitLab instances are kept)
 *   npm run settings -- rollback <version> make an earlier version current again
 *
 * A running server applies the change at once (settings_changed notification); no restart is needed.
 */
import { pool } from "../db/pool.ts";
import { migrate } from "../db/migrate.ts";
import {
  clearOperatorSettings,
  loadOperatorSettings,
  operatorHistory,
  rollbackOperatorSettings,
} from "../platform/operatorSettings.ts";

const [command, arg] = process.argv.slice(2);
let code = 0;
try {
  await migrate();
  await loadOperatorSettings();
  if (command === "history") {
    for (const v of await operatorHistory(50))
      console.log(
        [
          `v${v.version}${v.current ? " (current)" : ""}`,
          new Date(v.created_at).toISOString(),
          v.actor ?? "cli",
          v.action + (v.note ? ` ${v.note}` : ""),
          v.changed.join(",") || "-",
        ].join("\t"),
      );
  } else if (command === "reset") {
    const view = await clearOperatorSettings(null);
    console.log(`Settings reset to the startup values (version ${view.change.version}).`);
  } else if (command === "rollback" && /^\d+$/.test(arg ?? "")) {
    const view = await rollbackOperatorSettings(Number(arg), null);
    console.log(`Version ${arg} is current again (as version ${view.change.version}).`);
  } else {
    console.error("Usage: npm run settings -- history | reset | rollback <version>");
    code = 2;
  }
} catch (e) {
  console.error((e as Error).message);
  code = 1;
} finally {
  await pool.end().catch(() => {});
}
process.exit(code);
