import { EventEmitter } from "node:events";
import { connect, type Socket } from "node:net";
import { PassThrough, Writable } from "node:stream";
import { config } from "../../config.ts";

/**
 * Client of platform-sandboxd (hasaki-orbit-worker/internal/sandboxd): the execution daemon of a containerised
 * installation. This server keeps the database and auth secrets and executes nothing itself; a command is sent over a
 * Unix socket on a volume the two containers share, runs in the sandbox container and streams back. One connection is
 * one command; closing it stops the command and everything it started.
 *
 * Frames, both ways: [1 byte type][4 bytes big-endian length][payload].
 */
const FRAME = {
  request: 0x52, // R
  stdin: 0x49, // I
  stdinEnd: 0x45, // E
  signal: 0x53, // S
  started: 0x50, // P
  stdout: 0x4f, // O
  stderr: 0x65, // e
  result: 0x58, // X
  failure: 0x46, // F
} as const;
const MAX_FRAME = 16 * 1024 * 1024;
const STDIN_CHUNK = 512 * 1024;

/** In argv, launcher flags and environment values: the private directory of this request inside the sandbox. */
export const SANDBOX_FILES = "@@SANDBOX_FILES@@";

export interface SandboxRequest {
  argv: string[];
  cwd: string;
  /** The command's whole environment: nothing of the daemon's own is inherited. */
  env: Record<string, string>;
  stdin?: boolean;
  /** Flags of the process launcher (internal/supervise); set = the command runs under it. */
  supervise?: string[];
  /** Created 0600 in the request's private directory and removed with it when the command ends. */
  files?: Array<{ name: string; content: string; mode?: number }>;
  /** Files of the private directory returned with the result. */
  collect?: string[];
}

export interface SandboxCapabilities {
  /** The bubblewrap path when a nested sandbox can be created in the sandbox container, "" when it cannot. */
  bwrap: string;
  roots: string[];
  pid: number;
}

export const sandboxSocket = () => config.binaries.sandboxSocket ?? null;

function frame(kind: number, payload: Buffer | string) {
  const body = typeof payload === "string" ? Buffer.from(payload) : payload;
  const head = Buffer.alloc(5);
  head[0] = kind;
  head.writeUInt32BE(body.length, 1);
  return Buffer.concat([head, body]);
}

/** Calls `onFrame` for each complete frame of the stream. */
function reader(socket: Socket, onFrame: (kind: number, payload: Buffer) => void) {
  let pending: Buffer = Buffer.alloc(0);
  socket.on("data", (chunk: Buffer) => {
    pending = pending.length ? Buffer.concat([pending, chunk]) : chunk;
    while (pending.length >= 5) {
      const size = pending.readUInt32BE(1);
      if (size > MAX_FRAME) return void socket.destroy(new Error("sandbox frame too large"));
      if (pending.length < 5 + size) return;
      onFrame(pending[0], pending.subarray(5, 5 + size));
      pending = pending.subarray(5 + size);
    }
  });
}

/**
 * A command running in the sandbox, with the part of ChildProcess the platform uses: the three streams, pid (the
 * sandbox container's), exitCode / signalCode, kill(), and the "spawn", "exit", "close" and "error" events.
 */
export class SandboxProcess extends EventEmitter {
  readonly stdin: Writable | null;
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  pid: number | undefined;
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  killed = false;
  /** Files the request asked to collect (available from "exit" on). */
  files: Record<string, string> = {};
  private socket: Socket;
  private settled = false;

  constructor(path: string, request: SandboxRequest) {
    super();
    const socket = connect(path);
    this.socket = socket;
    this.stdin = request.stdin
      ? new Writable({
          write: (chunk: Buffer, _encoding, done) => {
            for (let at = 0; at < chunk.length; at += STDIN_CHUNK)
              socket.write(frame(FRAME.stdin, chunk.subarray(at, at + STDIN_CHUNK)));
            done();
          },
          final: (done) => {
            if (!socket.destroyed) socket.write(frame(FRAME.stdinEnd, ""));
            done();
          },
        })
      : null;
    // A write after the command ended is not an error worth crashing for (same as a closed pipe).
    this.stdin?.on("error", () => {});
    socket.once("connect", () =>
      socket.write(frame(FRAME.request, JSON.stringify({ op: "exec", ...request }))),
    );
    reader(socket, (kind, payload) => this.onFrame(kind, payload));
    socket.once("error", (error) => this.finish(null, null, error));
    socket.once("close", () =>
      this.finish(null, null, new Error("the sandbox closed the connection before a result")),
    );
  }

  private onFrame(kind: number, payload: Buffer) {
    if (kind === FRAME.stdout) this.stdout.write(payload);
    else if (kind === FRAME.stderr) this.stderr.write(payload);
    else if (kind === FRAME.started) {
      this.pid = (JSON.parse(payload.toString()) as { pid: number }).pid;
      this.emit("spawn");
    } else if (kind === FRAME.result) {
      const result = JSON.parse(payload.toString()) as {
        exit_code: number | null;
        signal?: string;
        files?: Record<string, string>;
      };
      this.files = result.files ?? {};
      this.finish(result.exit_code ?? null, (result.signal as NodeJS.Signals) || null);
    } else if (kind === FRAME.failure)
      this.finish(
        null,
        null,
        new Error((JSON.parse(payload.toString()) as { error: string }).error),
      );
  }

  private finish(code: number | null, signal: NodeJS.Signals | null, error?: Error) {
    if (this.settled) return;
    this.settled = true;
    this.exitCode = code;
    this.signalCode = signal;
    this.socket.destroy();
    this.stdout.end();
    this.stderr.end();
    this.stdin?.destroy();
    // Like child_process: "error" when the command never started, otherwise "exit" then "close".
    if (error && this.pid === undefined) this.emit("error", error);
    else {
      this.emit("exit", code, signal);
      this.emit("close", code, signal);
    }
  }

  kill(signal: NodeJS.Signals = "SIGTERM") {
    if (this.settled || this.socket.destroyed) return false;
    this.killed = true;
    this.socket.write(frame(FRAME.signal, signal));
    return true;
  }
}

/** Start a command in the sandbox container. Requires PLATFORM_SANDBOX_SOCKET. */
export function sandboxSpawn(request: SandboxRequest): SandboxProcess {
  const path = sandboxSocket();
  if (!path) throw new Error("PLATFORM_SANDBOX_SOCKET is not set");
  return new SandboxProcess(path, request);
}

function call<T>(body: Record<string, unknown>, timeoutMs = 5000): Promise<T> {
  const path = sandboxSocket();
  if (!path) return Promise.reject(new Error("PLATFORM_SANDBOX_SOCKET is not set"));
  return new Promise<T>((resolve, reject) => {
    const socket = connect(path);
    const timer = setTimeout(
      () => socket.destroy(new Error("the sandbox did not answer")),
      timeoutMs,
    );
    socket.once("connect", () => socket.write(frame(FRAME.request, JSON.stringify(body))));
    reader(socket, (kind, payload) => {
      clearTimeout(timer);
      const parsed = JSON.parse(payload.toString());
      if (kind === FRAME.result) resolve(parsed as T);
      else reject(new Error(parsed.error ?? "sandbox request failed"));
      socket.destroy();
    });
    socket.once("error", (error) => {
      clearTimeout(timer);
      reject(new Error(`sandbox ${path}: ${error.message}`));
    });
  });
}

let capabilities: { at: number; value: SandboxCapabilities } | null = null;
/** What the sandbox container can do (cached one minute): this server asks instead of probing its own container. */
export async function sandboxCapabilities(force = false): Promise<SandboxCapabilities> {
  if (!force && capabilities && Date.now() - capabilities.at < 60_000) return capabilities.value;
  const { capabilities: value } = await call<{ capabilities: SandboxCapabilities }>({
    op: "capabilities",
  });
  capabilities = { at: Date.now(), value };
  return value;
}

/** Live processes of the sandbox whose working directory is inside one of `roots`. */
export async function sandboxProcessesInside(roots: string[]): Promise<number[]> {
  return (await call<{ pids?: number[] }>({ op: "inside", roots })).pids ?? [];
}
