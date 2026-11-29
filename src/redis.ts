import { Redis } from "ioredis";
import { config } from "./config.ts";
import { log } from "./logging.ts";

/**
 * Optional Redis, used only to take load off PostgreSQL (shared session cache, shared read caches, live chat stream).
 *
 * Every call here is fail-soft: with no REDIS_URL, a lost connection or a slow command it resolves to a "nothing"
 * value (null / false / 0) within COMMAND_TIMEOUT_MS and the caller takes its database path. Commands are never queued
 * while disconnected, so an outage costs callers one immediate miss, not a wait. Nothing is stored only in Redis.
 * Decrypted credentials must never be written here.
 */
const COMMAND_TIMEOUT_MS = 250;

let url = config.redis.url || "";
let prefix = config.redis.prefix || "orbit:";
let client: Redis | null = null;
let subscriber: Redis | null = null;
let warned = false;
const handlers = new Map<string, Set<(message: string) => void>>();

function connect(role: "commands" | "subscriber") {
  const r = new Redis(url, {
    enableOfflineQueue: role === "subscriber",
    maxRetriesPerRequest: 1,
    connectTimeout: 2000,
    ...(role === "commands" ? { commandTimeout: COMMAND_TIMEOUT_MS } : {}),
    retryStrategy: (attempt) => Math.min(5000, 200 * attempt),
  });
  r.on("error", (e) => {
    if (warned) return;
    warned = true;
    log.warn(`redis unavailable (${e.message}); using the database until it is back`);
  });
  r.on("ready", () => {
    if (warned) log.info("redis connected again");
    warned = false;
  });
  return r;
}

const commands = () => (url ? (client ??= connect("commands")) : null);

export const redisEnabled = () => !!url;
/** Connected and accepting commands right now. */
export const redisReady = () => !!url && commands()?.status === "ready";
export const redisState = () => (!url ? "off" : (client?.status ?? "idle"));
const k = (key: string) => prefix + key;

async function run<T>(nothing: T, fn: (r: Redis) => Promise<T>): Promise<T> {
  const r = commands();
  if (!r || r.status !== "ready") return nothing;
  try {
    return await fn(r);
  } catch {
    return nothing;
  }
}

export const redis = {
  get: (key: string) => run<string | null>(null, (r) => r.get(k(key))),
  getBuffer: (key: string) => run<Buffer | null>(null, (r) => r.getBuffer(k(key))),
  /** True when stored. */
  set: (key: string, value: string | Buffer, ttlMs: number) =>
    run(
      false,
      async (r) => (await r.set(k(key), value, "PX", Math.max(1, Math.floor(ttlMs)))) === "OK",
    ),
  del: (...keys: string[]) =>
    keys.length ? run(0, (r) => r.del(...keys.map(k))) : Promise.resolve(0),
  incr: (key: string) => run<number | null>(null, (r) => r.incr(k(key))),
  /** Add to a set and (re)set the set's expiry. */
  remember: (key: string, member: string, ttlMs: number) =>
    run(false, async (r) => {
      await r
        .multi()
        .sadd(k(key), member)
        .pexpire(k(key), Math.max(1, Math.floor(ttlMs)))
        .exec();
      return true;
    }),
  members: (key: string) => run<string[]>([], (r) => r.smembers(k(key))),
  /** True when Redis accepted the message (whether or not anyone is subscribed). */
  publish: (channel: string, message: string) =>
    run(false, async (r) => (await r.publish(k(channel), message), true)),
};

/** Messages other processes publish on a channel. Resubscribed automatically after a reconnect. */
export function redisSubscribe(channel: string, onMessage: (message: string) => void) {
  if (!url) return () => {};
  const name = k(channel);
  if (!subscriber) {
    subscriber = connect("subscriber");
    subscriber.on("message", (ch: string, message: string) => {
      for (const h of handlers.get(ch) ?? []) {
        try {
          h(message);
        } catch (e) {
          log.error("redis subscriber:", (e as Error).message);
        }
      }
    });
  }
  let set = handlers.get(name);
  if (!set) {
    handlers.set(name, (set = new Set()));
    subscriber.subscribe(name).catch(() => {});
  }
  set.add(onMessage);
  return () => {
    if (!set.delete(onMessage) || set.size) return;
    handlers.delete(name);
    subscriber?.unsubscribe(name).catch(() => {});
  };
}

export async function closeRedis() {
  const open = [client, subscriber];
  client = subscriber = null;
  handlers.clear();
  for (const r of open) r?.disconnect();
}

/** Tests: point this process at another Redis (or none). */
export async function configureRedisForTests(next: { url?: string; prefix?: string }) {
  if (config.test.platformTest !== "1") throw new Error("Redis override disabled");
  await closeRedis();
  url = next.url ?? "";
  prefix = next.prefix ?? "orbit:";
  warned = false;
  const r = commands();
  if (r && r.status !== "ready")
    await new Promise<void>((resolve) => {
      const done = () => resolve();
      r.once("ready", done);
      setTimeout(done, 2000).unref();
    });
}
