import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { config } from "../src/config.ts";
import {
  assignWorkerInstance,
  executesRuns,
  NoWorkerOnlineError,
  registerInstance,
} from "../src/instances.ts";
import { pool, q, one } from "../src/db/pool.ts";
import { subscribe } from "../src/db/listener.ts";
import { migrate } from "../src/db/migrate.ts";
import { definitions } from "../src/workflow/definitions.ts";
import { startRun } from "../src/workflow/engine.ts";
import { EngineError } from "../src/workflow/mutations.ts";
import { claimJob, startScheduler } from "../src/workflow/scheduler.ts";
import { registerExecutor } from "../src/workflow/executors/registry.ts";
import { startJobSignals, stopJobSignals } from "../src/workflow/jobSignals.ts";

const exec = promisify(execFile);
/** A separate process registers itself the way a server of that role does (PLATFORM_ROLE → registry metadata). */
const register = (id: string, role: string) =>
  exec(
    process.execPath,
    ["--disable-warning=ExperimentalWarning", "test/fixtures/instance-worker.ts", "register"],
    { env: { ...process.env, PLATFORM_INSTANCE: id, PLATFORM_ROLE: role }, timeout: 15000 },
  );
const asRole = async <T>(role: typeof config.instance.role, fn: () => Promise<T>) => {
  const previous = config.instance.role;
  config.instance.role = role;
  try {
    return await fn();
  } finally {
    config.instance.role = previous;
  }
};
let seq = 0;
async function run() {
  const key = `roles-${++seq}`;
  await definitions.create({
    key,
    spec: {
      name: key,
      steps: [{ key: "only", type: "condition", name: "Only", config: { path: "inputs.ok" } }],
    },
  });
  return startRun({ definitionKey: key, outputLocale: "en" });
}

before(async () => {
  await migrate();
});
after(async () => {
  await stopJobSignals();
  await pool.end();
});

test("a node that executes runs keeps the runs it creates", async () => {
  assert.equal(config.instance.role, "all");
  assert.equal(executesRuns(), true);
  assert.equal(await assignWorkerInstance(), config.instanceId);
  assert.equal(await asRole("worker", () => assignWorkerInstance()), config.instanceId);
  assert.equal((await run()).worker_instance, config.instanceId);
});

test("an api node without a live worker refuses to create a run, with the reason", async () => {
  // Another api node is not a worker, however alive it is.
  await register("roles-api-peer", "api");
  await asRole("api", async () => {
    assert.equal(executesRuns(), false);
    await assert.rejects(assignWorkerInstance(), NoWorkerOnlineError);
    const before = await one<{ n: string }>(pool, "SELECT count(*) AS n FROM workflow_runs");
    await assert.rejects(
      run(),
      (e: unknown) =>
        e instanceof EngineError && e.status === 503 && /PLATFORM_ROLE=worker/.test(e.message),
    );
    const after = await one<{ n: string }>(pool, "SELECT count(*) AS n FROM workflow_runs");
    assert.equal(after!.n, before!.n);
  });
});

test("an api node assigns each new run to the live worker with the fewest unfinished runs", async () => {
  await register("roles-worker-a", "worker");
  await register("roles-worker-b", "all");
  assert.deepEqual(
    await q(
      pool,
      "SELECT instance_id, metadata->>'role' AS role FROM platform_instances WHERE instance_id LIKE 'roles-%' ORDER BY 1",
    ),
    [
      { instance_id: "roles-api-peer", role: "api" },
      { instance_id: "roles-worker-a", role: "worker" },
      { instance_id: "roles-worker-b", role: "all" },
    ],
  );
  await asRole("api", async () => {
    const first = await run();
    assert.equal(first.worker_instance, "roles-worker-a");
    // The api node never executes it: whatever this instance can still claim is one of its own earlier runs.
    for (let job = await claimJob("api-lane", 30); job; job = await claimJob("api-lane", 30))
      assert.notEqual(job.run_id, first.id);
    assert.equal((await run()).worker_instance, "roles-worker-b");
    await q(pool, "UPDATE workflow_runs SET status = 'COMPLETED' WHERE id = $1", [first.id]);
    assert.equal((await run()).worker_instance, "roles-worker-a");

    // A stopped worker, and one whose heartbeat is older than the offline window, get nothing.
    await q(
      pool,
      "UPDATE platform_instances SET stopped_at = now() WHERE instance_id = 'roles-worker-a'",
    );
    assert.equal(await assignWorkerInstance(), "roles-worker-b");
    await q(
      pool,
      "UPDATE platform_instances SET last_seen_at = now() - make_interval(secs => $1) WHERE instance_id = 'roles-worker-b'",
      [config.instance.offlineSeconds + 5],
    );
    await assert.rejects(assignWorkerInstance(), NoWorkerOnlineError);
  });
});

test("an api node announces runnable jobs with NOTIFY; a node that executes its own runs does not", async () => {
  await q(
    pool,
    "UPDATE platform_instances SET stopped_at = NULL, last_seen_at = now() WHERE instance_id = 'roles-worker-a'",
  );
  const heard: string[] = [];
  let wake: (() => void) | null = null;
  const unsubscribe = subscribe("workflow_jobs_runnable", (payload) => {
    heard.push(payload);
    wake?.();
  });
  await unsubscribe.ready;
  try {
    await run(); // role all: its own commit wakes its own workers
    await new Promise((r) => setTimeout(r, 300));
    assert.deepEqual(heard, []);
    await asRole("api", async () => {
      await startJobSignals();
      const notified = new Promise<void>((resolve) => (wake = resolve));
      const created = await run();
      assert.equal(created.worker_instance, "roles-worker-a");
      await Promise.race([
        notified,
        new Promise((_, reject) =>
          setTimeout(() => reject(new Error("no NOTIFY within 5 s")), 5000),
        ),
      ]);
      assert.equal(heard[0], config.instanceId);
    });
  } finally {
    await unsubscribe();
  }
});

test("a run created by an api process starts on the worker at once, not at the worker's next poll", async () => {
  registerExecutor("condition", {
    execute: async () => ({ kind: "completed", output: { result: true } }),
  });
  // This process is the only live worker; its poll is far too slow to explain a prompt start.
  await q(
    pool,
    "UPDATE platform_instances SET stopped_at = now() WHERE instance_id LIKE 'roles-%'",
  );
  await registerInstance();
  const scheduler = startScheduler({
    ...config.scheduler,
    workers: 1,
    lightWorkers: 0,
    pollMs: 120_000,
  });
  await startJobSignals();
  try {
    await new Promise((r) => setTimeout(r, 2000)); // earlier runs of this instance are done; the worker sleeps
    const { stdout } = await exec(
      process.execPath,
      ["--disable-warning=ExperimentalWarning", "test/fixtures/instance-worker.ts", "create-run"],
      {
        env: { ...process.env, PLATFORM_INSTANCE: "roles-api-process", PLATFORM_ROLE: "api" },
        timeout: 30000,
      },
    );
    const created = JSON.parse(stdout.trim().split("\n").pop()!);
    assert.equal(created.worker_instance, config.instanceId);
    let status = "";
    for (let i = 0; i < 100 && status !== "COMPLETED"; i++) {
      await new Promise((r) => setTimeout(r, 100));
      status = (await one<{ status: string }>(
        pool,
        "SELECT status FROM workflow_runs WHERE id = $1",
        [created.id],
      ))!.status;
    }
    assert.equal(status, "COMPLETED");
  } finally {
    await scheduler.stop();
  }
});
