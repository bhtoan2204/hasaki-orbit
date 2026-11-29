import { config } from "../config.ts";
import { onCommittedWrite, pool } from "../db/pool.ts";
import { subscribe, type Unsubscribe } from "../db/listener.ts";
import { executesRuns } from "../instances.ts";
import { ignoreError } from "../ignoreError.ts";
import { log } from "../logging.ts";
import { JOBS_RUNNABLE } from "./mutations.ts";
import { wakeForRemoteJobs } from "./scheduler.ts";

const CHANNEL = "workflow_jobs_runnable";
let unsubscribe: Unsubscribe | null = null;
let announcing = false;

/**
 * Runnable jobs across instances. An "api" node executes nothing: whenever it commits a job that may be claimable (a
 * new run, an approval, an answer, a retry) it announces it with NOTIFY, and nodes that execute runs wake an idle
 * worker at once instead of at their next poll. Nodes that execute their own runs do not announce: their own commit
 * already wakes their workers, and their runs are never another node's to claim. A lost notification only costs the
 * poll interval.
 */
export async function startJobSignals() {
  if (!executesRuns()) {
    if (!announcing) {
      announcing = true;
      onCommittedWrite((tables) => {
        if (!announcing || !tables.has(JOBS_RUNNABLE)) return;
        pool
          .query("SELECT pg_notify($1, $2)", [CHANNEL, config.instanceId])
          .catch(ignoreError("workflow.job_signal_notify"));
      });
    }
    return;
  }
  await unsubscribe?.();
  // After a reconnect, notifications sent meanwhile are gone: look once.
  const u = subscribe(CHANNEL, () => wakeForRemoteJobs(), wakeForRemoteJobs);
  unsubscribe = u;
  await u.ready.catch((e) => log.error(`job signal listener: ${(e as Error).message}`));
}

export async function stopJobSignals() {
  announcing = false;
  const u = unsubscribe;
  unsubscribe = null;
  await u?.();
}
