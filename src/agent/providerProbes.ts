import { antigravityConfig, codexConfig, config, copilotConfig } from "../config.ts";
import type { AgentProvider } from "./provider.ts";
import { ProviderNotConnectedError, withProviderLogin } from "./providerAuth.ts";
import type { DiscoveryProbe } from "./providerDiscovery.ts";
import type { ModelEffortsConstraint } from "./effortDerivation.ts";
import { antigravityCapabilities } from "./providers/antigravity/capabilities.ts";
import { claudeCapabilities, claudeDiscovery } from "./providers/claude/capabilities.ts";
import {
  codexCapabilities,
  lookupCodexModelEfforts,
  resetCapabilitiesCache as resetCodexCache,
} from "./providers/codex/capabilities.ts";
import {
  copilotCapabilities,
  resetCapabilitiesCache as resetCopilotCache,
} from "./providers/copilot/capabilities.ts";
import {
  cursorBinary,
  cursorCapabilities,
  resetCapabilitiesCache as resetCursorCache,
} from "./providers/cursor/capabilities.ts";

export interface ProviderReadiness {
  ok: boolean;
  error?: string;
  quota: string;
  cost: string;
}

export interface ProviderProbeAdapter {
  discovery(refresh: boolean): { bin: string; probe: DiscoveryProbe };
  preflight(opts: { model: string; effort: string }): Promise<{ ok: boolean; error?: string }>;
  readiness(opts: {
    model?: string | null;
    reasoning_effort?: string | null;
  }): Promise<ProviderReadiness>;
}

/**
 * A probe runs as the current owner's login for that provider. An owner who has not connected it gets "not ready"
 * with the reason, never a probe of the worker's own login.
 */
async function asOwner<T extends { ok: boolean }>(
  provider: Exclude<AgentProvider, "claude">,
  probe: () => Promise<T>,
): Promise<T | { ok: false; error: string; kind: "auth" }> {
  try {
    return await withProviderLogin(provider, probe);
  } catch (e) {
    if (e instanceof ProviderNotConnectedError)
      return { ok: false, error: e.message, kind: "auth" };
    throw e;
  }
}
const notReady = { quota: "unknown", cost: "unknown" } as const;

/** A saved or removed credential changes what the probes would say: forget their cached answers. */
export function resetProviderProbeCaches() {
  resetCodexCache();
  resetCopilotCache();
  resetCursorCache();
}

const ADAPTERS: Record<AgentProvider, ProviderProbeAdapter> = {
  claude: {
    discovery: () => ({
      bin: config.agent.claudeBin ?? "sdk",
      probe: claudeDiscovery,
    }),
    preflight: () => claudeCapabilities(),
    readiness: () => claudeCapabilities(),
  },
  codex: {
    discovery: (refresh) => ({
      bin: codexConfig().bin,
      probe: async () => {
        const c = await codexCapabilities(refresh, { model: "", effort: "" });
        return { ...c, models: c.models?.map((m) => ({ ...m, name: m.slug })) };
      },
    }),
    preflight: (opts) => codexCapabilities(false, opts),
    readiness: async (agent) => {
      const c = await codexCapabilities(false, {
        model: agent.model ?? "",
        effort: agent.reasoning_effort ?? "",
      });
      return { ok: c.ok, error: c.error, quota: "unknown", cost: "unknown" };
    },
  },
  cursor: {
    discovery: (refresh) => ({
      bin: cursorBinary(),
      probe: async () => cursorCapabilities(refresh),
    }),
    preflight: () => cursorCapabilities(),
    readiness: async (agent) => {
      const c = await cursorCapabilities();
      return {
        ok: c.ok && (!agent.model || !!c.supportsModel),
        error:
          c.error ?? (agent.model && !c.supportsModel ? "Cursor --model unsupported" : undefined),
        quota: "unknown",
        cost: "unknown",
      };
    },
  },
  antigravity: {
    discovery: (refresh) => ({
      bin: antigravityConfig().bin,
      probe: async () => antigravityCapabilities(refresh, { model: "", effort: "" }),
    }),
    preflight: (opts) => antigravityCapabilities(false, opts),
    readiness: async (agent) => {
      const c = await antigravityCapabilities(false, {
        model: agent.model ?? "",
        effort: agent.reasoning_effort ?? "",
      });
      return { ok: c.ok, error: c.error, quota: "unknown", cost: "unknown" };
    },
  },
  copilot: {
    discovery: (refresh) => ({
      bin: copilotConfig().bin,
      probe: async () => copilotCapabilities(refresh, { model: "", effort: "" }),
    }),
    preflight: (opts) => copilotCapabilities(false, opts),
    readiness: async (agent) => {
      const c = await copilotCapabilities(false, {
        model: agent.model ?? "",
        effort: agent.reasoning_effort ?? "",
      });
      return { ok: c.ok, error: c.error, quota: "unknown", cost: "unknown" };
    },
  },
};

/** Returns the binary identifier and catalog discovery probe for a provider. */
export function discoverProviderAdapter(provider: AgentProvider, refresh = false) {
  const adapter = ADAPTERS[provider].discovery(refresh);
  if (provider === "claude") return adapter;
  return {
    bin: adapter.bin,
    probe: (() => asOwner(provider, adapter.probe)) as DiscoveryProbe,
  };
}

/** Runs the preflight CLI/auth readiness check for providers whose runtime enables preflight probes. */
export function probePreflightCapability(
  provider: AgentProvider,
  opts: { model: string; effort: string },
): Promise<{ ok: boolean; error?: string }> {
  if (provider === "claude") return ADAPTERS.claude.preflight(opts);
  return asOwner(provider, () => ADAPTERS[provider].preflight(opts));
}

/** Checks provider readiness prior to run creation, optimization, or handoff. */
export async function probeHandoffReadiness(
  provider: AgentProvider,
  agent: { model?: string | null; reasoning_effort?: string | null },
): Promise<ProviderReadiness> {
  if (provider === "claude") return ADAPTERS.claude.readiness(agent);
  const r = await asOwner(provider, () => ADAPTERS[provider].readiness(agent));
  return "quota" in r ? r : { ...r, ...notReady };
}

/**
 * Claim-time per-model effort list for auto-derive clamp. Returns null on non-Codex,
 * catalog miss, or timeout so callers fall back to provider-only clamp.
 */
export async function probeModelEfforts(
  provider: AgentProvider,
  model: string | null | undefined,
): Promise<ModelEffortsConstraint | null> {
  if (provider !== "codex") return null;
  try {
    const efforts = await withProviderLogin("codex", () => lookupCodexModelEfforts(model));
    if (!efforts) return null;
    return { provider: "codex", model: model ?? null, efforts };
  } catch {
    return null;
  }
}
