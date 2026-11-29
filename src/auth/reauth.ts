import { one, pool, q } from "../db/pool.ts";
import { HttpError } from "../http/error.ts";
import { audit, type Actor } from "../authz/access.ts";
import { verifyPassword } from "./password.ts";
import { userByUsername } from "./users.ts";

/**
 * Password confirmation before sensitive administrative changes. A stolen or unattended admin session cannot redirect
 * integrations, lift budgets or roll settings back: those need the password again unless it was given (at sign-in or
 * here) within the last RECENT_MS. The state lives on the session row, so every instance sees it.
 */
export const RECENT_MS = 10 * 60_000;
/** HTTP status of "confirm your password first": the UI asks for it and repeats the request. */
export const CONFIRMATION_REQUIRED = 428;
const MAX_FAILURES = 5;
const FAILURE_WINDOW_MS = 15 * 60_000;

export async function recentlyAuthenticated(userId: number, now = Date.now()) {
  const row = await one<{ at: Date }>(
    pool,
    `SELECT max(reauthenticated_at) AS at FROM sessions
      WHERE user_id = $1 AND revoked_at IS NULL AND expires_at > now()`,
    [userId],
  );
  return !!row?.at && now - new Date(row.at).getTime() < RECENT_MS;
}

export async function requireRecentAuth(actor: Actor) {
  if (!(await recentlyAuthenticated(actor.id)))
    throw new HttpError(CONFIRMATION_REQUIRED, "Confirm your password to make this change");
}

export async function confirmPassword(actor: Actor, password: unknown) {
  const failures = await one<{ n: number }>(
    pool,
    `SELECT count(*)::int AS n FROM audit_log
      WHERE actor_id = $1 AND action = 'auth.confirm.failed' AND created_at > $2`,
    [actor.id, new Date(Date.now() - FAILURE_WINDOW_MS)],
  );
  if ((failures?.n ?? 0) >= MAX_FAILURES)
    throw new HttpError(429, "Too many wrong passwords. Try again later.");
  const row = await userByUsername(actor.username);
  const ok =
    !!row && row.active && (await verifyPassword(row.password_hash, String(password ?? "")));
  if (!ok) {
    await audit(actor.id, "auth.confirm.failed", "user", String(actor.id));
    // Not 401: the session itself is still valid.
    throw new HttpError(403, "Wrong password");
  }
  await q(
    pool,
    `UPDATE sessions SET reauthenticated_at = now()
      WHERE user_id = $1 AND revoked_at IS NULL AND expires_at > now()`,
    [actor.id],
  );
  await audit(actor.id, "auth.confirm", "user", String(actor.id));
  return { ok: true, valid_for_ms: RECENT_MS };
}
