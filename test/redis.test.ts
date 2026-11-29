import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { createServer } from "node:net";
import { Redis } from "ioredis";
import { config } from "../src/config.ts";
import { closeRedis, configureRedisForTests, redis, redisReady } from "../src/redis.ts";
import {
  cachedSession,
  forgetUserSessions,
  rememberSession,
  sharedSession,
  shareSession,
} from "../src/auth/sessionCache.ts";
import { CacheAside, StaleWhileRevalidate, invalidateTables } from "../src/cache/index.ts";
import { emitStreamEvent } from "../src/chat/events.ts";

/** A private redis-server for this file; every test is skipped where the binary is not installed. */
const skip =
  spawnSync("redis-server", ["--version"]).status === 0 ? false : "redis-server is not installed";
let server: ChildProcess | null = null;
let url = "";
const PREFIX = "t:";
const settle = () => new Promise((r) => setTimeout(r, 60));

before(async () => {
  if (skip) return;
  const port = await new Promise<number>((resolve) => {
    const s = createServer().listen(0, "127.0.0.1", () => {
      const p = (s.address() as { port: number }).port;
      s.close(() => resolve(p));
    });
  });
  server = spawn(
    "redis-server",
    ["--port", String(port), "--bind", "127.0.0.1", "--save", "", "--appendonly", "no"],
    { stdio: "ignore" },
  );
  url = `redis://127.0.0.1:${port}/0`;
  for (let i = 0; i < 100 && !redisReady(); i++) {
    await configureRedisForTests({ url, prefix: PREFIX });
    if (!redisReady()) await settle();
  }
  assert.ok(redisReady(), "test redis-server did not start");
});
after(async () => {
  await closeRedis();
  server?.kill();
});

test("without Redis, and with an unreachable one, every call is an immediate miss, never an error", async (t) => {
  if (skip) return t.skip(skip);
  await configureRedisForTests({});
  assert.equal(await redis.get("k"), null);
  assert.equal(await redis.set("k", "v", 1000), false);
  await configureRedisForTests({ url: "redis://127.0.0.1:9/0", prefix: PREFIX });
  const started = Date.now();
  assert.equal(await redis.get("k"), null);
  assert.equal(await redis.publish("c", "m"), false);
  assert.deepEqual(await redis.members("s"), []);
  assert.ok(Date.now() - started < 1000, "an outage must not make callers wait");
  await configureRedisForTests({ url, prefix: PREFIX });
  assert.ok(redisReady());
});

test("sessions: a lookup is shared between instances and a revocation removes the shared entry at once", async (t) => {
  if (skip) return t.skip(skip);
  const user = { id: 41, username: "a", role: "member", active: true, csrf: "c" };
  const expires = Date.now() + 3_600_000;
  shareSession("hash-1", 41, expires, user);
  shareSession("hash-2", 41, expires, user);
  shareSession("hash-other", 42, expires, { ...user, id: 42 });
  await settle();
  // "Another instance": nothing local for this hash.
  assert.equal(cachedSession("hash-1"), undefined);
  assert.deepEqual(await sharedSession("hash-1"), user);
  assert.deepEqual(cachedSession("hash-1"), user, "a shared hit is kept locally");
  // An expired session is not served from the shared level.
  shareSession("hash-old", 43, Date.now() + 40, user);
  await new Promise((r) => setTimeout(r, 120));
  assert.equal(await sharedSession("hash-old"), undefined);

  await forgetUserSessions(41);
  assert.equal(cachedSession("hash-1"), undefined);
  assert.equal(await sharedSession("hash-1"), undefined);
  assert.equal(await sharedSession("hash-2"), undefined);
  assert.ok(await sharedSession("hash-other"), "another user's sessions are untouched");
  rememberSession("hash-local", 41, expires, user);
  assert.deepEqual(cachedSession("hash-local"), user);
});

test("read caches: a second instance reads the first one's load; an invalidation retires it for everyone", async (t) => {
  if (skip) return t.skip(skip);
  const a = new CacheAside<{ at: Date; n: number }>("t.shared", ["t_shared_table"], 60_000);
  const b = new CacheAside<{ at: Date; n: number }>("t.shared", ["t_shared_table"], 60_000);
  let loads = 0;
  const load = async () => ({ at: new Date(0), n: ++loads });
  assert.equal((await a.get("k", load)).n, 1);
  await settle();
  const fromShared = await b.get("k", load);
  assert.equal(fromShared.n, 1, "the other instance did not query again");
  assert.ok(fromShared.at instanceof Date, "values keep their types (not JSON)");
  assert.equal(loads, 1);

  invalidateTables(["t_shared_table"]);
  await settle();
  assert.equal(
    (await b.get("k", load)).n,
    2,
    "a value loaded before the write is never served again",
  );
  await settle();
  assert.equal((await a.get("k", load)).n, 2);
  assert.equal(loads, 2);

  const s1 = new StaleWhileRevalidate<number>("t.swr", 60_000, 600_000);
  const s2 = new StaleWhileRevalidate<number>("t.swr", 60_000, 600_000);
  let aggregates = 0;
  assert.equal(await s1.get("30|1", async () => ++aggregates), 1);
  await settle();
  assert.equal(await s2.get("30|1", async () => ++aggregates), 1);
  assert.equal(aggregates, 1, "the expensive aggregate ran once for both instances");
});

test("chat stream: live deltas go through Redis and are never stored", async (t) => {
  if (skip) return t.skip(skip);
  const other = new Redis(url);
  const received: Array<{ from: string; row: { id: number; kind: string; data: unknown } }> = [];
  await other.subscribe(`${PREFIX}chat:stream`);
  other.on("message", (_c, m) => received.push(JSON.parse(m)));
  try {
    // No database exists in unit tests: "live" proves no row was written.
    const how = await emitStreamEvent({
      conversationId: 1,
      ownerId: 2,
      turnId: 3,
      kind: "response.delta",
      data: { attempt: 1, step: 0, offset: 0, text: "Xin chào" },
    });
    assert.equal(how, "live");
    await settle();
    assert.equal(received.length, 1);
    assert.equal(received[0].from, config.instanceId);
    assert.equal(received[0].row.id, 0);
    assert.equal(received[0].row.kind, "response.delta");
  } finally {
    other.disconnect();
  }
});
