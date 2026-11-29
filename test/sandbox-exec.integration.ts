/**
 * The containerised execution path: with PLATFORM_SANDBOX_SOCKET set, supervised processes start in
 * platform-sandboxd (built here from hasaki-orbit-worker) instead of in this process. Without it nothing changes.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { join } from "node:path";
import { goToolchain, requireGoToolchain } from "./fixtures/platformGo.ts";
import { config } from "../src/config.ts";
import { workerDir } from "../src/platform/workerRepo.ts";

if (!goToolchain()) {
  requireGoToolchain("sandbox execution daemon");
} else {
  const { superviseSpawn } = await import("../src/agent/process/supervisor.ts");
  const { sandboxCapabilities, sandboxProcessesInside } =
    await import("../src/agent/process/sandboxClient.ts");
  const { bwrapAvailable, sandboxContainerBoundary } =
    await import("../src/platform/selfDevelopment.ts");

  // Unix socket paths are short: a directory directly under /tmp.
  const dir = mkdtempSync("/tmp/ctp-sbx-");
  const workspace = realpathSync(mkdtempSync(join(dir, "ws-")));
  const socket = join(dir, "d.sock");
  let daemon: ChildProcess;

  const text = async (stream: NodeJS.ReadableStream) => {
    let out = "";
    for await (const chunk of stream) out += chunk;
    return out;
  };
  const parentOf = (pid: number) =>
    Number(/^PPid:\s+(\d+)/m.exec(readFileSync(`/proc/${pid}/status`, "utf8"))![1]);
  const running = (pid: number) => {
    try {
      // A zombie still answers the signal until it is reaped.
      return !/\) Z /.test(readFileSync(`/proc/${pid}/stat`, "utf8"));
    } catch {
      return false;
    }
  };
  const options = (script: string, extra: Partial<Parameters<typeof superviseSpawn>[0]> = {}) => ({
    command: "/bin/sh",
    args: ["-c", script],
    cwd: workspace,
    env: { PATH: process.env.PATH, GIVEN: "from-core" },
    class: "verification" as const,
    graceMs: 1000,
    ...extra,
  });

  before(async () => {
    const built = spawnSync("go", ["build", "-o", `${dir}/`, "./cmd/platform-sandboxd"], {
      cwd: workerDir,
      stdio: "inherit",
    });
    if (built.status !== 0) throw new Error("platform-sandboxd build failed");
    daemon = spawn(join(dir, "platform-sandboxd"), ["--socket", socket, "--root", workspace], {
      // The daemon's own environment plays the sandbox container: none of it may reach a command.
      env: { PATH: process.env.PATH, DAEMON_ONLY: "must-not-leak" },
      stdio: "ignore",
    });
    for (let i = 0; i < 100 && !existsSync(socket); i++)
      await new Promise((r) => setTimeout(r, 50));
    assert.ok(existsSync(socket), "platform-sandboxd is listening");
    config.binaries.sandboxSocket = socket;
  });
  after(() => {
    config.binaries.sandboxSocket = undefined;
    daemon?.kill("SIGTERM");
    rmSync(dir, { recursive: true, force: true });
  });

  test("a supervised command runs in the sandbox daemon: streams, stdin, exit code and the launcher's report", async () => {
    const proc = await superviseSpawn(
      options('echo "given=$GIVEN daemon=[$DAEMON_ONLY]"; echo warn >&2; cat; exit 5'),
    );
    assert.equal(proc.engine, "go");
    const [stdout, stderr] = [text(proc.child.stdout), text(proc.child.stderr)];
    await new Promise((resolve) => proc.child.once("spawn", resolve));
    // Its launcher is a child of the daemon, not of this process.
    assert.equal(parentOf(proc.child.pid!), daemon.pid);
    proc.child.stdin!.write("typed in core\n");
    proc.child.stdin!.end();
    const report = await proc.done;
    assert.equal(await stdout, "given=from-core daemon=[]\ntyped in core\n");
    assert.equal(await stderr, "warn\n");
    assert.equal(proc.child.exitCode, 5);
    assert.equal(report.engine, "go");
    assert.equal(report.exit_code, 5);
    assert.equal(report.outcome, "exited");
    assert.ok(report.duration_ms >= 0);
  });

  test("stop ends the command and what it started in the sandbox; the report says canceled", async () => {
    const proc = await superviseSpawn(options("sh -c 'echo child $$; sleep 120' & wait"));
    let out = "";
    proc.child.stdout.on("data", (chunk) => (out += chunk));
    for (let i = 0; i < 100 && !out.includes("child "); i++)
      await new Promise((r) => setTimeout(r, 50));
    const child = Number(out.trim().split(" ")[1]);
    assert.ok(running(child), "the nested process started");
    assert.deepEqual(
      (await sandboxProcessesInside([workspace])).includes(child),
      true,
      "the daemon sees it inside the workspace",
    );
    const stopped = Date.now();
    proc.stop();
    const report = await proc.done;
    assert.equal(report.outcome, "canceled");
    assert.ok(Date.now() - stopped < 10_000);
    for (let i = 0; i < 100 && running(child); i++) await new Promise((r) => setTimeout(r, 50));
    assert.equal(running(child), false, "nothing of the command survives");
  });

  test("a command that cannot start in the sandbox is a start failure with the daemon's reason", async () => {
    const proc = await superviseSpawn(options("echo never", { cwd: "/etc" }));
    const errored = new Promise<Error>((resolve) => proc.child.once("error", resolve));
    const report = await proc.done;
    assert.equal(report.outcome, "start_failed");
    assert.match(report.error ?? "", /outside the sandbox roots/);
    assert.match((await errored).message, /outside the sandbox roots/);
  });

  test("bubblewrap is asked of the sandbox, and the container is the boundary when it has none", async () => {
    const capabilities = await sandboxCapabilities(true);
    assert.equal(capabilities.pid, daemon.pid);
    assert.deepEqual(capabilities.roots, [workspace]);
    assert.equal(await bwrapAvailable(), capabilities.bwrap || null);
    assert.equal(sandboxContainerBoundary(), true);
  });

  test("without the socket the command starts in this process, as before", async () => {
    config.binaries.sandboxSocket = undefined;
    const engine = config.supervision.engine;
    config.supervision.engine = "typescript";
    try {
      assert.equal(sandboxContainerBoundary(), false);
      const proc = await superviseSpawn(options("echo local"));
      assert.equal(proc.engine, "typescript");
      assert.equal(parentOf(proc.child.pid!), process.pid);
      assert.equal(await text(proc.child.stdout), "local\n");
      assert.equal((await proc.done).exit_code, 0);
    } finally {
      config.supervision.engine = engine;
      config.binaries.sandboxSocket = socket;
    }
  });
}
