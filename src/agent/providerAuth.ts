import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { currentUserId } from "../auth/execution.ts";
import { deleteUserSecret, getUserSecret, putUserSecret } from "../auth/secrets.ts";
import { config } from "../config.ts";
import { one, pool } from "../db/pool.ts";
import { fixtureLoginEnabled } from "./claudeAuth.ts";

/**
 * Whose account a Codex, Cursor or Copilot process runs on: the same rule as Claude (claudeAuth.ts). Every user
 * connects their own credential in Integrations; it is stored encrypted and reaches only the CLI process doing that
 * user's work. The worker's own logins (`codex login`, `agent login`, `copilot login`, CURSOR_API_KEY) are never
 * used for anyone: without a credential the provider is "not connected" for that user.
 *
 *   cursor   an API key                     → CURSOR_API_KEY
 *   copilot  a GitHub token                 → COPILOT_GITHUB_TOKEN, with a private COPILOT_HOME
 *   codex    the user's ~/.codex/auth.json  → a private CODEX_HOME holding it (Codex refreshes it there)
 *
 * Antigravity keeps its Google login in the home directory and offers no other way to supply it, so it cannot be
 * connected per user and does not run (see ANTIGRAVITY_UNSUPPORTED).
 */
export const CONNECTABLE = ["codex", "cursor", "copilot"] as const;
export type ConnectableProvider = (typeof CONNECTABLE)[number];
type Provider = ConnectableProvider | "antigravity";

const SECRET_KIND: Record<ConnectableProvider, string> = {
  codex: "codex_auth_json",
  cursor: "cursor_api_key",
  copilot: "copilot_github_token",
};
const LABEL: Record<Provider, string> = {
  codex: "Codex",
  cursor: "Cursor",
  copilot: "GitHub Copilot",
  antigravity: "Antigravity",
};

export const ANTIGRAVITY_UNSUPPORTED =
  "Antigravity cannot be connected per user (its CLI only reads a Google login from the home directory), and the platform does not run agents on the server's own account. Use another provider.";

export class ProviderNotConnectedError extends Error {
  code = "PROVIDER_NOT_CONNECTED";
  provider: Provider;
  constructor(provider: Provider) {
    super(
      provider === "antigravity"
        ? ANTIGRAVITY_UNSUPPORTED
        : `${LABEL[provider]} is not connected for this account. Save your own ${LABEL[provider]} credential in Integrations → AI providers. The platform does not run it on another account.`,
    );
    this.provider = provider;
  }
}

/** Validates what the user pasted and returns what is stored. Messages never echo the value. */
export function parseProviderCredential(provider: ConnectableProvider, raw: unknown): string {
  const value = String(raw ?? "").trim();
  if (!value) throw new Error(`${LABEL[provider]} credential is required`);
  if (value.length > 20_000) throw new Error("Credential is too long");
  if (provider === "cursor") {
    if (!/^[A-Za-z0-9_.:-]{20,}$/.test(value))
      throw new Error("Not a Cursor API key. Create one in Cursor → Settings → Integrations.");
    return value;
  }
  if (provider === "copilot") {
    // Classic personal tokens (ghp_) cannot call Copilot; fine-grained and OAuth tokens can.
    if (/^ghp_/.test(value))
      throw new Error(
        "Classic GitHub tokens (ghp_) do not work with Copilot. Create a fine-grained token with the Copilot Requests permission.",
      );
    if (!/^(github_pat_|gho_|ghu_)[A-Za-z0-9_]{20,}$/.test(value))
      throw new Error(
        "Not a GitHub token for Copilot. Paste a fine-grained token (github_pat_…) with the Copilot Requests permission.",
      );
    return value;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    throw new Error("Paste the whole content of ~/.codex/auth.json (it is JSON).");
  }
  const tokens = (parsed as { tokens?: Record<string, unknown> } | null)?.tokens;
  if (
    !tokens ||
    typeof tokens.access_token !== "string" ||
    typeof tokens.refresh_token !== "string"
  )
    throw new Error(
      "This is not a ChatGPT sign-in. Run `codex login` with your ChatGPT account and paste ~/.codex/auth.json; API keys bill per token and are refused.",
    );
  // Only the subscription sign-in is kept: an API key in the file would move Codex to per-token billing.
  return JSON.stringify({ ...(parsed as object), OPENAI_API_KEY: null });
}

export type ProviderLogin =
  | { source: "user"; userId: number; env: Record<string, string> }
  | { source: "fixture"; env: Record<string, string> }
  | { source: "none"; env: Record<string, string> };

const homeFor = (owner: string, provider: string) => {
  const dir = join(config.dataDir, "provider-homes", owner, provider);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
};

/**
 * The user's private CODEX_HOME. auth.json is written when the saved credential is new or changed, never on every
 * run: Codex refreshes its tokens in place and that refreshed file must survive.
 */
function codexHome(userId: number, credential: string) {
  const dir = homeFor(`user-${userId}`, "codex");
  const marker = join(dir, ".credential-sha256");
  const digest = createHash("sha256").update(credential).digest("hex");
  const file = join(dir, "auth.json");
  if (!existsSync(file) || !existsSync(marker) || readFileSync(marker, "utf8") !== digest) {
    writeFileSync(file, credential, { mode: 0o600 });
    chmodSync(file, 0o600);
    writeFileSync(marker, digest, { mode: 0o600 });
  }
  return dir;
}

/** Environment that makes a CLI unable to find the worker's own login: an empty private home. */
const noLoginEnv = (provider: Provider): Record<string, string> =>
  provider === "codex"
    ? { CODEX_HOME: homeFor("none", "codex") }
    : provider === "copilot"
      ? { COPILOT_HOME: homeFor("none", "copilot") }
      : {};

export async function providerLogin(
  provider: Provider,
  userId: number | null = currentUserId(),
): Promise<ProviderLogin> {
  if (provider !== "antigravity") {
    const secret = userId ? await getUserSecret(userId, SECRET_KIND[provider]) : null;
    if (secret && userId) {
      const env: Record<string, string> =
        provider === "cursor"
          ? { CURSOR_API_KEY: secret }
          : provider === "copilot"
            ? { COPILOT_GITHUB_TOKEN: secret, COPILOT_HOME: homeFor(`user-${userId}`, "copilot") }
            : { CODEX_HOME: codexHome(userId, secret) };
      return { source: "user", userId, env };
    }
  }
  return fixtureLoginEnabled()
    ? { source: "fixture", env: {} }
    : { source: "none", env: noLoginEnv(provider) };
}

const scope = new AsyncLocalStorage<{ provider: Provider; login: ProviderLogin }>();

/**
 * Runs `fn` as the current owner's login for `provider`: every process the adapter starts inside it gets that login
 * (applyProviderLogin). Refuses before anything starts when the owner has not connected the provider.
 */
export async function withProviderLogin<T>(provider: Provider, fn: () => Promise<T>): Promise<T> {
  const login = await providerLogin(provider);
  if (login.source === "none") throw new ProviderNotConnectedError(provider);
  return scope.run({ provider, login }, fn);
}

/**
 * What an adapter adds to (and removes from) the environment of a CLI process. Outside withProviderLogin, and outside
 * the test fixture, the result points the CLI at an empty home and carries no key: the worker's login is unreachable.
 */
export function applyProviderLogin(provider: Provider, env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const active = scope.getStore();
  const login = active?.provider === provider ? active.login : null;
  if (login?.source === "fixture" || (!login && fixtureLoginEnabled())) return env;
  const out = { ...env };
  delete out.CURSOR_API_KEY;
  return { ...out, ...(login ? login.env : noLoginEnv(provider)) };
}

/** Part of a capability cache key: a probe result is one user's, never the next user's. */
export const providerLoginKey = () => String(currentUserId() ?? 0);
export const providerLoggedInByUser = (provider: Provider) => {
  const active = scope.getStore();
  return active?.provider === provider && active.login.source === "user";
};

/** Integrations: connected or not, and since when. The credential itself is never returned. */
export async function providerStatus(provider: ConnectableProvider, userId: number) {
  const row = await one<{ updated_at: Date }>(
    pool,
    "SELECT updated_at FROM user_secrets WHERE user_id = $1 AND kind = $2",
    [userId, SECRET_KIND[provider]],
  );
  return { provider, personal: !!row, configured: !!row, connected_at: row?.updated_at ?? null };
}

export async function setProviderCredential(
  provider: ConnectableProvider,
  userId: number,
  raw: unknown,
) {
  await putUserSecret(userId, SECRET_KIND[provider], parseProviderCredential(provider, raw));
  return providerStatus(provider, userId);
}

export async function clearProviderCredential(provider: ConnectableProvider, userId: number) {
  await deleteUserSecret(userId, SECRET_KIND[provider]);
  return providerStatus(provider, userId);
}

export const isConnectable = (value: string): value is ConnectableProvider =>
  (CONNECTABLE as readonly string[]).includes(value);
