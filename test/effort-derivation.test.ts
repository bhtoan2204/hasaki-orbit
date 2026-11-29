import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { AGENT_PROVIDERS } from "../src/agent/provider.ts";
import {
  AUTO_EFFORT_CEILING,
  DEFAULT_EFFORT_MATRIX,
  deriveReasoningEffort,
  EFFORT_LADDER,
  pinEffortIfSupported,
  snapshotEffortDerivation,
  type EffortMatrix,
} from "../src/agent/effortDerivation.ts";

const ALL_SCOPES = ["*", "MICRO", "FAST", "STANDARD", "DEEP", "UNKNOWN_SCOPE"] as const;
const ALL_ROLES = ["agent", "coding_agent", "verifier"] as const;

describe("effortDerivation pure module", () => {
  test("constants enforce ceiling high and expected default matrix", () => {
    assert.equal(AUTO_EFFORT_CEILING, "high");
    assert.deepEqual(EFFORT_LADDER, ["none", "minimal", "low", "medium", "high", "xhigh", "max"]);
    assert.equal(DEFAULT_EFFORT_MATRIX["*"]?.coding_agent, "medium");
    assert.equal(DEFAULT_EFFORT_MATRIX.DEEP?.agent, "medium");
    assert.equal(DEFAULT_EFFORT_MATRIX.DEEP?.coding_agent, "high");
    assert.equal(DEFAULT_EFFORT_MATRIX.DEEP?.verifier, "medium");
    assert.equal(DEFAULT_EFFORT_MATRIX.FAST?.coding_agent, "medium");
    assert.equal(DEFAULT_EFFORT_MATRIX.FAST?.agent, "low");
    assert.equal(DEFAULT_EFFORT_MATRIX.MICRO?.coding_agent, "low");
  });

  test("returns null when config is absent or mode is off", () => {
    assert.equal(
      deriveReasoningEffort({ provider: "claude", scope: "DEEP", role: "coding_agent" }),
      null,
    );
    assert.equal(
      deriveReasoningEffort({
        provider: "claude",
        scope: "DEEP",
        role: "coding_agent",
        config: { mode: "off", matrix: DEFAULT_EFFORT_MATRIX },
      }),
      null,
    );
  });

  test("every (scope x role x provider) combination never emits max or xhigh", () => {
    for (const provider of AGENT_PROVIDERS) {
      for (const scope of ALL_SCOPES) {
        for (const role of ALL_ROLES) {
          const derived = deriveReasoningEffort({
            provider,
            scope,
            role,
            config: { mode: "auto", matrix: DEFAULT_EFFORT_MATRIX },
          });
          if (provider === "cursor") {
            assert.equal(derived, null, `cursor/${scope}/${role} must return null`);
            continue;
          }
          assert.ok(derived, `${provider}/${scope}/${role} should derive an effort`);
          assert.notEqual(derived.value, "max");
          assert.notEqual(derived.value, "xhigh");
        }
      }
    }
  });

  test("matrix overrides attempting max or xhigh are capped to AUTO_EFFORT_CEILING (high) with clamped suffix", () => {
    const greedyMatrix: EffortMatrix = {
      DEEP: { coding_agent: "max", agent: "xhigh", verifier: "high" },
      "*": { coding_agent: "max" },
    };
    const maxDerived = deriveReasoningEffort({
      provider: "claude",
      scope: "DEEP",
      role: "coding_agent",
      config: { mode: "auto", matrix: greedyMatrix },
    });
    assert.deepEqual(maxDerived, {
      value: "high",
      source: "auto: profile DEEP/coding_agent (clamped to high)",
    });

    const xhighDerived = deriveReasoningEffort({
      provider: "codex",
      scope: "DEEP",
      role: "agent",
      config: { mode: "auto", matrix: greedyMatrix },
    });
    assert.deepEqual(xhighDerived, {
      value: "high",
      source: "auto: profile DEEP/agent (clamped to high)",
    });
  });

  test("falls back unknown scopes to '*' matrix row", () => {
    const res = deriveReasoningEffort({
      provider: "claude",
      scope: "CUSTOM_UNKNOWN",
      role: "coding_agent",
      config: { mode: "auto", matrix: DEFAULT_EFFORT_MATRIX },
    });
    assert.deepEqual(res, {
      value: "medium",
      source: "auto: profile */coding_agent",
    });
  });

  test("clamps strictly downwards with gapped effort sets (never jumps upwards) and returns null when none <= desired", () => {
    // ["low", "high"] + desired "medium" => "low"
    const clampedDown = deriveReasoningEffort({
      provider: "codex",
      scope: "STANDARD",
      role: "coding_agent",
      model: "gpt-test",
      config: { mode: "auto", matrix: DEFAULT_EFFORT_MATRIX },
      modelEfforts: { provider: "codex", model: "gpt-test", efforts: ["low", "high"] },
    });
    assert.deepEqual(clampedDown, {
      value: "low",
      source: "auto: profile STANDARD/coding_agent (clamped to low)",
    });

    // ["high"] + desired "low" => null (no supported level <= low)
    const impossible = deriveReasoningEffort({
      provider: "codex",
      scope: "FAST",
      role: "agent",
      model: "high-only-model",
      config: { mode: "auto", matrix: DEFAULT_EFFORT_MATRIX },
      modelEfforts: { provider: "codex", model: "high-only-model", efforts: ["high"] },
    });
    assert.equal(impossible, null);
  });

  test("ignores modelEfforts when provider or model mismatches final resolved pair", () => {
    const mismatchedModel = deriveReasoningEffort({
      provider: "codex",
      scope: "STANDARD",
      role: "coding_agent",
      model: "gpt-other",
      config: { mode: "auto", matrix: DEFAULT_EFFORT_MATRIX },
      modelEfforts: { provider: "codex", model: "gpt-test", efforts: ["low", "high"] },
    });
    assert.deepEqual(mismatchedModel, {
      value: "medium",
      source: "auto: profile STANDARD/coding_agent",
    });

    const mismatchedProvider = deriveReasoningEffort({
      provider: "claude",
      scope: "STANDARD",
      role: "coding_agent",
      model: "gpt-test",
      config: { mode: "auto", matrix: DEFAULT_EFFORT_MATRIX },
      modelEfforts: { provider: "codex", model: "gpt-test", efforts: ["low", "high"] },
    });
    assert.deepEqual(mismatchedProvider, {
      value: "medium",
      source: "auto: profile STANDARD/coding_agent",
    });
  });

  test("cursor does not throw and derives null", () => {
    assert.equal(
      deriveReasoningEffort({
        provider: "cursor",
        scope: "DEEP",
        role: "coding_agent",
        config: { mode: "auto", matrix: DEFAULT_EFFORT_MATRIX },
      }),
      null,
    );
  });

  test("pinEffortIfSupported returns empty object when inactive or provider lacks effort support", () => {
    assert.deepEqual(pinEffortIfSupported({ provider: "claude", active: false }), {});
    assert.deepEqual(pinEffortIfSupported({ provider: "codex", active: false }), {});
    assert.deepEqual(pinEffortIfSupported({ provider: "cursor", active: true }), {});
    assert.deepEqual(pinEffortIfSupported({ provider: "claude", active: true }), {
      reasoning_effort: "low",
    });
    assert.deepEqual(pinEffortIfSupported({ provider: "codex", active: true }), {
      reasoning_effort: "low",
    });
  });

  test("snapshotEffortDerivation returns undefined when disabled and clones matrix when enabled", () => {
    assert.equal(snapshotEffortDerivation(false), undefined);
    const snap = snapshotEffortDerivation(true);
    assert.ok(snap);
    assert.equal(snap.mode, "auto");
    assert.equal(snap.matrix?.DEEP?.coding_agent, "high");
    assert.notEqual(snap.matrix, DEFAULT_EFFORT_MATRIX);
  });
});

import { legacyAgentConfiguration, parseAgentConfiguration } from "../src/agent/configuration.ts";

describe("AgentConfiguration effort_derivation schema (commit 2)", () => {
  test("accepts optional effort_derivation while keeping version 1", () => {
    const base = legacyAgentConfiguration();
    const withDerivation = parseAgentConfiguration({
      ...base,
      effort_derivation: snapshotEffortDerivation(true),
    });
    assert.equal(withDerivation.version, 1);
    assert.equal(withDerivation.effort_derivation?.mode, "auto");
    assert.equal(withDerivation.effort_derivation?.matrix?.DEEP?.coding_agent, "high");

    const without = parseAgentConfiguration(base);
    assert.equal(without.effort_derivation, undefined);
  });
});
