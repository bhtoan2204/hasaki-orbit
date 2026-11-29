import { config } from "../config.ts";
import { redis, redisEnabled } from "../redis.ts";
/**
 * Short-lived, in-process cache of session lookups. Every authenticated request starts with a session lookup; with a
 * remote database that is a full network round trip before any work. Entries live at most SESSION_CACHE_MS (default
 * 10 s) and never beyond the session's own expiry.
 *
 * Revocation: this process drops entries at once on login (other sessions of the user are revoked), logout, password
 * change and deactivation. Another instance sharing the database may keep honouring a revoked session for up to
 * SESSION_CACHE_MS. Set SESSION_CACHE_MS=0 to disable the cache.
 *
 * With Redis (REDIS_URL) there is a second, shared level: a lookup this process has not seen is first asked there, so
 * one database lookup serves every instance for up to SHARED_SESSION_MS, and a revocation deletes the shared entry at
 * once. Keys are session token hashes; the value is the public user and the CSRF token, never the session token.
 */
export const SESSION_CACHE_MS = Math.max(0, Number(config.server.sessionCacheMs ?? 10_000) || 0);
const MAX_ENTRIES = 5000;
export const SHARED_SESSION_MS = 60_000;
const sharedKey = (hash: string) => `sess:${hash}`;
const userKey = (userId: number) => `sess:u:${userId}`;
const sharedOn = () => !!SESSION_CACHE_MS && redisEnabled();

interface Entry<U> {
  at: number;
  expiresAt: number;
  userId: number;
  user: U;
}
const cache = new Map<string, Entry<unknown>>();

export function cachedSession<U>(hash: string, now = Date.now()): U | undefined {
  if (!SESSION_CACHE_MS) return undefined;
  const e = cache.get(hash);
  if (!e) return undefined;
  if (now - e.at > SESSION_CACHE_MS || e.expiresAt <= now) {
    cache.delete(hash);
    return undefined;
  }
  return e.user as U;
}

export function rememberSession<U>(
  hash: string,
  userId: number,
  expiresAt: number,
  user: U,
  now = Date.now(),
) {
  if (!SESSION_CACHE_MS) return;
  if (cache.size >= MAX_ENTRIES) cache.delete(cache.keys().next().value!);
  cache.set(hash, { at: now, expiresAt, userId, user });
}

/** A session another instance (or this one, before its local entry expired) looked up. Kept locally once found. */
export async function sharedSession<U>(hash: string, now = Date.now()): Promise<U | undefined> {
  if (!sharedOn()) return undefined;
  const raw = await redis.get(sharedKey(hash));
  if (!raw) return undefined;
  try {
    const e = JSON.parse(raw) as { userId: number; expiresAt: number; user: U };
    if (!(e.expiresAt > now)) return undefined;
    rememberSession(hash, e.userId, e.expiresAt, e.user, now);
    return e.user;
  } catch {
    return undefined;
  }
}

/** Offer a session just read from the database to the other instances. Best effort; never awaited by a request. */
export function shareSession<U>(hash: string, userId: number, expiresAt: number, user: U) {
  if (!sharedOn()) return;
  const ttl = Math.min(SHARED_SESSION_MS, expiresAt - Date.now());
  if (ttl <= 0) return;
  // The per-user index is what lets a revocation find every shared entry of that user.
  void redis
    .remember(userKey(userId), hash, SHARED_SESSION_MS * 2)
    .then(
      (ok) => ok && redis.set(sharedKey(hash), JSON.stringify({ userId, expiresAt, user }), ttl),
    );
}

/** Drop one session (logout) or every cached session of a user (login elsewhere, password change, deactivation). */
export async function forgetSession(hash: string) {
  cache.delete(hash);
  if (sharedOn()) await redis.del(sharedKey(hash));
}
export async function forgetUserSessions(userId: number) {
  for (const [k, e] of cache) if (e.userId === userId) cache.delete(k);
  if (!sharedOn()) return;
  const hashes = await redis.members(userKey(userId));
  await redis.del(userKey(userId), ...hashes.map(sharedKey));
}
