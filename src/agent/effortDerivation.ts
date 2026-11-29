/**
 * Context-aware reasoning effort derivation (pure, deterministic).
 * Only imports provider leaf types and static capabilities so workflow/eval modules never form cycles.
 */
import type { AgentProvider } from "./provider.ts";
import { providerCapabilities } from "./providerCapabilities.ts";

export const EFFORT_LADDER = ["none", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
export type EffortLevel = (typeof EFFORT_LADDER)[number];

export const AUTO_EFFORT_CEILING = "high" as const;
export type DerivedEffort = "none" | "minimal" | "low" | "medium" | "high";

export type EffortDerivationScope = "*" | "MICRO" | "FAST" | "STANDARD" | "DEEP";
export type EffortDerivationRole = "agent" | "coding_agent" | "verifier";
export type EffortMatrix = Partial<
  Record<EffortDerivationScope, Partial<Record<EffortDerivationRole, EffortLevel>>>
>;

export interface EffortDerivationConfig {
  mode: "auto" | "off";
  matrix?: EffortMatrix;
}

export interface ModelEffortsConstraint {
  provider: AgentProvider;
  model?: string | null;
  efforts: readonly string[] | null;
}

const KNOWN_SCOPES = new Set<string>(["*", "MICRO", "FAST", "STANDARD", "DEEP"]);
const KNOWN_ROLES = new Set<string>(["agent", "coding_agent", "verifier"]);

export const DEFAULT_EFFORT_MATRIX: Readonly<
  Record<EffortDerivationScope, Readonly<Record<EffortDerivationRole, DerivedEffort>>>
> = {
  "*": { agent: "medium", coding_agent: "medium", verifier: "medium" },
  MICRO: { agent: "low", coding_agent: "low", verifier: "low" },
  FAST: { agent: "low", coding_agent: "medium", verifier: "low" },
  STANDARD: { agent: "medium", coding_agent: "medium", verifier: "medium" },
  DEEP: { agent: "medium", coding_agent: "high", verifier: "medium" },
};

function effortRank(value: string): number {
  return (EFFORT_LADDER as readonly string[]).indexOf(value);
}

const CEILING_RANK = effortRank(AUTO_EFFORT_CEILING);

function capToCeiling(effort: EffortLevel): DerivedEffort {
  const rank = effortRank(effort);
  if (rank < 0 || rank > CEILING_RANK) return AUTO_EFFORT_CEILING;
  return effort as DerivedEffort;
}

/** Clamps strictly downwards (<= desired and <= ceiling); never jumps upwards and returns null if none match. */
function clampDown(desired: DerivedEffort, supported: readonly string[]): DerivedEffort | null {
  if (supported.length === 0) return null;
  const maxAllowedRank = Math.min(effortRank(desired), CEILING_RANK);
  let best: DerivedEffort | null = null;
  let bestRank = -1;
  for (const candidate of supported) {
    const rank = effortRank(candidate);
    if (rank >= 0 && rank <= maxAllowedRank && rank > bestRank) {
      best = candidate as DerivedEffort;
      bestRank = rank;
    }
  }
  return best;
}

/** Returns an immutable deep-cloned snapshot config when auto-derivation is enabled, else undefined. */
export function snapshotEffortDerivation(enabled: boolean): EffortDerivationConfig | undefined {
  if (!enabled) return undefined;
  return {
    mode: "auto",
    matrix: {
      "*": { ...DEFAULT_EFFORT_MATRIX["*"] },
      MICRO: { ...DEFAULT_EFFORT_MATRIX.MICRO },
      FAST: { ...DEFAULT_EFFORT_MATRIX.FAST },
      STANDARD: { ...DEFAULT_EFFORT_MATRIX.STANDARD },
      DEEP: { ...DEFAULT_EFFORT_MATRIX.DEEP },
    },
  };
}

export interface DeriveReasoningEffortInput {
  provider: AgentProvider;
  scope: string;
  role: string;
  model?: string | null;
  config?: EffortDerivationConfig | null;
  modelEfforts?: ModelEffortsConstraint | null;
}

export interface DerivedReasoningEffort {
  value: DerivedEffort;
  source: string;
}

/**
 * Derives reasoning_effort from (scope, role, provider) and optional matching model constraints.
 * Returns null if derivation is disabled, unmapped, or the provider/model has no supported level <= target.
 */
export function deriveReasoningEffort(
  input: DeriveReasoningEffortInput,
): DerivedReasoningEffort | null {
  if (!input.config || input.config.mode !== "auto") return null;

  const resolvedScope: EffortDerivationScope = KNOWN_SCOPES.has(input.scope)
    ? (input.scope as EffortDerivationScope)
    : "*";
  if (!KNOWN_ROLES.has(input.role)) return null;
  const resolvedRole = input.role as EffortDerivationRole;

  const matrix = input.config.matrix;
  const rawDesired =
    matrix?.[resolvedScope]?.[resolvedRole] ??
    matrix?.["*"]?.[resolvedRole] ??
    DEFAULT_EFFORT_MATRIX[resolvedScope]?.[resolvedRole] ??
    DEFAULT_EFFORT_MATRIX["*"]?.[resolvedRole];
  if (!rawDesired) return null;

  const desiredCapped = capToCeiling(rawDesired);
  const providerSupported = providerCapabilities(input.provider).controls.efforts;
  let clamped = clampDown(desiredCapped, providerSupported);
  if (!clamped) return null;

  const me = input.modelEfforts;
  if (me && me.efforts !== null && me.provider === input.provider) {
    const modelMatches = (me.model ?? null) === (input.model ?? null);
    if (modelMatches) {
      clamped = clampDown(clamped, me.efforts);
      if (!clamped) return null;
    }
  }

  // Final post-condition ceiling guard after every calculation path: never return "xhigh" or "max".
  const finalRank = effortRank(clamped);
  let finalValue: DerivedEffort =
    finalRank < 0 || finalRank > CEILING_RANK ? AUTO_EFFORT_CEILING : clamped;
  if (effortRank(finalValue) > CEILING_RANK) {
    finalValue = AUTO_EFFORT_CEILING;
  }

  const adjusted = finalValue !== rawDesired;
  const baseSource = `auto: profile ${resolvedScope}/${resolvedRole}`;
  return {
    value: finalValue,
    source: adjusted ? `${baseSource} (clamped to ${finalValue})` : baseSource,
  };
}

export interface PinEffortInput {
  provider: AgentProvider;
  active: boolean;
  effort?: DerivedEffort;
}

/**
 * Pins a low/requested effort only when derivation is active AND the provider supports that exact level.
 * Returns {} when inactive or unsupported (e.g. Cursor) so pre-existing behavior stays unchanged and valid.
 */
export function pinEffortIfSupported(
  input: PinEffortInput,
): { reasoning_effort: DerivedEffort } | Record<string, never> {
  if (!input.active) return {};
  const desired = capToCeiling(input.effort ?? "low");
  const supported = providerCapabilities(input.provider).controls.efforts;
  if (!supported.includes(desired)) return {};
  return { reasoning_effort: desired };
}
