import { currentUserId } from "../auth/execution.ts";
import { deleteUserSecret, getUserSecret, putUserSecret } from "../auth/secrets.ts";
import { config } from "../config.ts";
import { one, pool } from "../db/pool.ts";
import { agentEnvironment } from "./environment.ts";

/**
 * Whose Claude subscription a piece of work spends. Every user connects their own Claude Code token (from
 * `claude setup-token`); it is stored encrypted in user_secrets and handed only to the Claude CLI process that runs
 * that user's work. There is no shared login: the server's own Claude account is never used for anyone's work, and a
 * user who has not connected a token cannot run Claude.
 */
export const CLAUDE_TOKEN_KIND = "claude_oauth_token";

export const CLAUDE_NOT_CONNECTED =
  "Claude is not connected for this account. Run `claude setup-token` on your machine and save the token in Integrations → Claude Code. The platform does not run Claude on another account.";

export class ClaudeNotConnectedError extends Error {
  code = "CLAUDE_NOT_CONNECTED";
  constructor() {
    super(CLAUDE_NOT_CONNECTED);
  }
}

/** A Claude Code subscription token (sk-ant-oat…). API keys bill per token and are refused. */
export function parseClaudeToken(raw: unknown): string {
  const token = String(raw ?? "").trim();
  if (!token) throw new Error("Claude Code token is required");
  if (/^sk-ant-api/i.test(token))
    throw new Error(
      "This is an Anthropic API key (billed per token). Paste the subscription token printed by `claude setup-token` (it starts with sk-ant-oat).",
    );
  if (!/^sk-ant-oat\d{2}-[A-Za-z0-9_-]{20,}$/.test(token))
    throw new Error(
      "Not a Claude Code token. Run `claude setup-token` and paste the whole value it prints (it starts with sk-ant-oat).",
    );
  return token;
}

export type ClaudeAuth =
  | { source: "user"; userId: number; token: string }
  /** Test suites only (PLATFORM_TEST): the fake CLI/SDK the tests install, which needs no stored token. */
  | { source: "fixture" }
  | { source: "none" };

/**
 * The automated suites drive Claude through a fake CLI/SDK and store no token. Only under PLATFORM_TEST, and never in
 * a production process, a missing token resolves to that fixture instead of a refusal.
 */
let fixtureLogin = config.test.platformTest === "1" && config.system.nodeEnv !== "production";
/** Whether a missing login resolves to the test fixture (see above). The other providers follow the same switch. */
export const fixtureLoginEnabled = () => fixtureLogin;
export function setClaudeFixtureLoginForTests(on: boolean) {
  if (config.test.platformTest !== "1") throw new Error("Claude fixture login is test-only");
  fixtureLogin = on;
}

/** The login the current execution owner's Claude work runs on. Never another user's token. */
export async function claudeAuth(userId: number | null = currentUserId()): Promise<ClaudeAuth> {
  const token = userId ? await getUserSecret(userId, CLAUDE_TOKEN_KIND) : null;
  if (token && userId) return { source: "user", userId, token };
  return fixtureLogin ? { source: "fixture" } : { source: "none" };
}

/**
 * The environment of a Claude CLI process for a resolved login. The server's own CLAUDE_CODE_OAUTH_TOKEN never reaches
 * it: a user's token replaces it, and with no login it is removed, so a process started anyway cannot authenticate.
 */
export function claudeEnvironmentFor(auth: ClaudeAuth, base: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env = agentEnvironment(base, "claude");
  if (auth.source !== "fixture") delete env.CLAUDE_CODE_OAUTH_TOKEN;
  if (auth.source === "user") env.CLAUDE_CODE_OAUTH_TOKEN = auth.token;
  if (config.agent.claudeSubprocessEnvScrub !== false) env.CLAUDE_CODE_SUBPROCESS_ENV_SCRUB = "1";
  return env;
}

/** Environment for the current owner's Claude process. Throws when that owner has no usable login. */
export async function claudeEnvironment(
  base: NodeJS.ProcessEnv,
): Promise<{ env: NodeJS.ProcessEnv; auth: Exclude<ClaudeAuth, { source: "none" }> }> {
  const auth = await claudeAuth();
  if (auth.source === "none") throw new ClaudeNotConnectedError();
  return { env: claudeEnvironmentFor(auth, base), auth };
}

/**
 * A copy of `value` with every occurrence of the secret removed from its strings (the same object when there is
 * none). Applied to what a Claude session reports before it is stored: a token an agent managed to print never
 * reaches run history.
 */
export function withoutSecret<T>(value: T, secret: string | null | undefined): T {
  if (!secret) return value;
  const walk = (v: unknown, depth: number): unknown => {
    if (typeof v === "string")
      return v.includes(secret) ? v.replaceAll(secret, "<claude-token>") : v;
    if (!v || typeof v !== "object" || depth > 12) return v;
    if (Array.isArray(v)) {
      let out: unknown[] | null = null;
      v.forEach((item, i) => {
        const next = walk(item, depth + 1);
        if (next !== item) (out ??= v.slice())[i] = next;
      });
      return out ?? v;
    }
    let out: Record<string, unknown> | null = null;
    for (const [k, item] of Object.entries(v)) {
      const next = walk(item, depth + 1);
      if (next !== item) (out ??= { ...(v as Record<string, unknown>) })[k] = next;
    }
    return out ?? v;
  };
  return walk(value, 0) as T;
}

/** What the Integrations page shows. The token itself is never returned, not even masked. */
export async function claudeStatus(userId: number) {
  const row = await one<{ updated_at: Date }>(
    pool,
    "SELECT updated_at FROM user_secrets WHERE user_id = $1 AND kind = $2",
    [userId, CLAUDE_TOKEN_KIND],
  );
  return {
    configured: !!row,
    personal: !!row,
    source: row ? "user" : "none",
    connected_at: row?.updated_at ?? null,
  };
}

export async function setClaudeToken(userId: number, raw: unknown) {
  await putUserSecret(userId, CLAUDE_TOKEN_KIND, parseClaudeToken(raw));
  return claudeStatus(userId);
}

export async function clearClaudeToken(userId: number) {
  await deleteUserSecret(userId, CLAUDE_TOKEN_KIND);
  return claudeStatus(userId);
}
