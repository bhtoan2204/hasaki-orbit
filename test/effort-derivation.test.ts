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

import {
  environmentAgentConfiguration,
  parseAgentConfiguration,
  previewAgentValues,
  refreshEnvironmentDefaults,
  resolveAgentValues,
  type AgentConfiguration,
} from "../src/agent/configuration.ts";
import { handoffOverride, resolveStepAgent } from "../src/agent/stepAgent.ts";

describe("AgentConfiguration effort_derivation schema (commit 2)", () => {
  test("accepts optional effort_derivation while keeping version 1", () => {
    const base = environmentAgentConfiguration();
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

/** Helper: build a minimal AgentConfiguration with effort_derivation. */
function configWithDerivation(mode: "auto" | "off" | undefined): AgentConfiguration {
  const doc = environmentAgentConfiguration();
  for (const provider of Object.keys(doc.providers) as Array<keyof typeof doc.providers>) {
    delete doc.providers[provider].defaults.reasoning_effort;
  }
  if (mode === undefined) delete doc.effort_derivation;
  else
    doc.effort_derivation =
      mode === "auto" ? snapshotEffortDerivation(true)! : { mode: "off" as const };
  return doc;
}

describe("resolveAgentValues effort derivation (commit 3)", () => {
  test("environmentAgentConfiguration omits empty reasoning_effort (undefined, not null)", () => {
    const doc = environmentAgentConfiguration();
    // Claude hardcodes effort: "" → must not write null
    assert.equal(doc.providers.claude.defaults.reasoning_effort, undefined);
    assert.equal(doc.providers.claude.default_sources?.reasoning_effort, "legacy provider default");
  });

  test("refreshEnvironmentDefaults clears legacy null but keeps provider-default null", () => {
    const legacyNull = environmentAgentConfiguration();
    legacyNull.providers.claude.defaults.reasoning_effort = null;
    legacyNull.providers.claude.default_sources = {
      ...legacyNull.providers.claude.default_sources,
      reasoning_effort: "legacy provider default",
    };
    const cleaned = refreshEnvironmentDefaults(legacyNull);
    assert.equal(cleaned.providers.claude.defaults.reasoning_effort, undefined);

    const explicitNull = environmentAgentConfiguration();
    explicitNull.providers.claude.defaults.reasoning_effort = null;
    explicitNull.providers.claude.default_sources = {
      ...explicitNull.providers.claude.default_sources,
      reasoning_effort: "provider default",
    };
    const kept = refreshEnvironmentDefaults(explicitNull);
    assert.equal(kept.providers.claude.defaults.reasoning_effort, null);
  });

  test("derives when all layers are undefined and mode is auto", () => {
    const doc = configWithDerivation("auto");
    const { values, sources } = resolveAgentValues(doc, "claude", "DEEP", "coding_agent");
    assert.equal(values.reasoning_effort, "high");
    assert.match(sources.reasoning_effort!, /^auto: profile DEEP\/coding_agent/);
  });

  test("does not derive when mode is off or field is absent", () => {
    for (const mode of ["off", undefined] as const) {
      const doc = configWithDerivation(mode);
      const { values, sources } = resolveAgentValues(doc, "claude", "DEEP", "coding_agent");
      assert.equal(values.reasoning_effort, undefined);
      assert.equal(sources.reasoning_effort, "account/CLI default (external)");
    }
  });

  test("explicit null at step blocks derivation", () => {
    const doc = configWithDerivation("auto");
    const { values, sources } = resolveAgentValues(doc, "claude", "STANDARD", "agent", {
      reasoning_effort: null,
    });
    assert.equal(values.reasoning_effort, null);
    assert.equal(sources.reasoning_effort, "step");
  });

  test("explicit null at profile scope/role blocks derivation", () => {
    const doc = configWithDerivation("auto");
    doc.providers.claude.profiles = { DEEP: { coding_agent: { reasoning_effort: null } } };
    const { values, sources } = resolveAgentValues(doc, "claude", "DEEP", "coding_agent");
    assert.equal(values.reasoning_effort, null);
    assert.equal(sources.reasoning_effort, "profile DEEP/coding_agent");
  });

  test("explicit null at profile */role blocks derivation", () => {
    const doc = configWithDerivation("auto");
    doc.providers.claude.profiles = { "*": { coding_agent: { reasoning_effort: null } } };
    const { values, sources } = resolveAgentValues(doc, "claude", "DEEP", "coding_agent");
    assert.equal(values.reasoning_effort, null);
    assert.equal(sources.reasoning_effort, "profile */coding_agent");
  });

  test("explicit null at provider default blocks derivation", () => {
    const doc = configWithDerivation("auto");
    doc.providers.claude.defaults.reasoning_effort = null;
    doc.providers.claude.default_sources = {
      ...doc.providers.claude.default_sources,
      reasoning_effort: "provider default",
    };
    const { values, sources } = resolveAgentValues(doc, "claude", "DEEP", "coding_agent");
    assert.equal(values.reasoning_effort, null);
    assert.equal(sources.reasoning_effort, "provider default");
  });

  test("explicit effort at profile or provider default wins over derive", () => {
    const doc = configWithDerivation("auto");
    doc.providers.claude.profiles = { DEEP: { coding_agent: { reasoning_effort: "low" } } };
    const profiled = resolveAgentValues(doc, "claude", "DEEP", "coding_agent");
    assert.equal(profiled.values.reasoning_effort, "low");
    assert.equal(profiled.sources.reasoning_effort, "profile DEEP/coding_agent");

    const doc2 = configWithDerivation("auto");
    doc2.providers.claude.defaults.reasoning_effort = "medium";
    doc2.providers.claude.default_sources = {
      ...doc2.providers.claude.default_sources,
      reasoning_effort: "provider default",
    };
    const defaulted = resolveAgentValues(doc2, "claude", "DEEP", "coding_agent");
    assert.equal(defaulted.values.reasoning_effort, "medium");
    assert.equal(defaulted.sources.reasoning_effort, "provider default");
  });

  test("Cursor auto-derive leaves effort undefined without throwing", () => {
    const doc = configWithDerivation("auto");
    const { values, sources } = resolveAgentValues(doc, "cursor", "DEEP", "coding_agent");
    assert.equal(values.reasoning_effort, undefined);
    assert.equal(sources.reasoning_effort, "account/CLI default (external)");
  });

  test("truth table sample: scope×role×provider expected efforts", () => {
    const cases: Array<[string, string, string, string]> = [
      ["claude", "MICRO", "agent", "low"],
      ["claude", "FAST", "agent", "low"],
      ["claude", "FAST", "coding_agent", "medium"],
      ["claude", "STANDARD", "coding_agent", "medium"],
      ["claude", "DEEP", "coding_agent", "high"],
      ["claude", "DEEP", "verifier", "medium"],
      ["codex", "MICRO", "agent", "low"],
      ["codex", "DEEP", "coding_agent", "high"],
    ];
    for (const [provider, scope, role, expected] of cases) {
      const doc = configWithDerivation("auto");
      const { values } = resolveAgentValues(doc, provider as "claude" | "codex", scope, role);
      assert.equal(
        values.reasoning_effort,
        expected,
        `${provider}/${scope}/${role}: expected ${expected} got ${values.reasoning_effort}`,
      );
    }
  });

  test("resolveStepAgent and previewAgentValues agree on derived value and field_sources", () => {
    const doc = configWithDerivation("auto");
    const run = { agent_provider: "claude", profile: "DEEP", agent_configuration: doc };
    const step = { type: "coding_agent", config: {} };
    const resolved = resolveStepAgent(run, step);
    assert.ok(resolved);
    assert.equal(resolved.reasoning_effort, "high");
    assert.match(resolved.field_sources!.reasoning_effort!, /^auto: profile DEEP\/coding_agent/);

    const preview = previewAgentValues(doc, "claude", "DEEP", "coding_agent", {});
    assert.equal(preview.values.reasoning_effort, resolved.reasoning_effort);
    assert.equal(preview.sources.reasoning_effort, resolved.field_sources!.reasoning_effort);
  });

  test("frozen run without effort_derivation does not derive after flag would be on", () => {
    const doc = configWithDerivation(undefined);
    const result = resolveStepAgent(
      { agent_provider: "claude", profile: "DEEP", agent_configuration: doc },
      { type: "coding_agent", config: {} },
    );
    assert.ok(result);
    assert.equal(result.reasoning_effort, undefined);
  });

  test("modelEfforts clamp is applied only when provider/model match", () => {
    const doc = configWithDerivation("auto");
    const clamped = resolveAgentValues(
      doc,
      "codex",
      "STANDARD",
      "coding_agent",
      {},
      {
        modelEfforts: { provider: "codex", model: "gpt-test", efforts: ["low", "high"] },
      },
    );
    // Without a resolved model matching gpt-test, clamp is skipped (provider-only).
    assert.equal(clamped.values.reasoning_effort, "medium");

    doc.providers.codex.defaults.model = "gpt-test";
    const matched = resolveAgentValues(
      doc,
      "codex",
      "STANDARD",
      "coding_agent",
      {},
      {
        modelEfforts: { provider: "codex", model: "gpt-test", efforts: ["low", "high"] },
      },
    );
    assert.equal(matched.values.reasoning_effort, "low");
    assert.match(matched.sources.reasoning_effort!, /clamped to low/);
  });
});

describe("pinEffortIfSupported activation (commit 4)", () => {
  test("returns {} when inactive even if provider supports low", () => {
    assert.deepEqual(pinEffortIfSupported({ provider: "claude", active: false }), {});
  });

  test("pins low when active and supported; skips Cursor", () => {
    assert.deepEqual(pinEffortIfSupported({ provider: "claude", active: true }), {
      reasoning_effort: "low",
    });
    assert.deepEqual(pinEffortIfSupported({ provider: "cursor", active: true }), {});
  });

  test("explicit medium pin is not forced down by pinEffortIfSupported", () => {
    assert.deepEqual(pinEffortIfSupported({ provider: "claude", active: true, effort: "medium" }), {
      reasoning_effort: "medium",
    });
  });
});

import { join } from "node:path";
import { probeModelEfforts } from "../src/agent/providerProbes.ts";

describe("probeModelEfforts (commit 4)", () => {
  test("returns null for non-codex providers", async () => {
    assert.equal(await probeModelEfforts("claude", "sonnet"), null);
  });

  test("returns gpt-test efforts from fake-codex catalog", async () => {
    const previous = process.env.CODEX_BIN;
    process.env.CODEX_BIN = join(import.meta.dirname, "fixtures/fake-codex.mjs");
    try {
      const result = await probeModelEfforts("codex", "gpt-test");
      assert.ok(result);
      assert.equal(result.provider, "codex");
      assert.equal(result.model, "gpt-test");
      assert.deepEqual(result.efforts as string[], ["low", "high"]);
    } finally {
      if (previous === undefined) delete process.env.CODEX_BIN;
      else process.env.CODEX_BIN = previous;
    }
  });
});

describe("provider handoff leaves the effort to the new provider (PR2)", () => {
  const step = {
    type: "coding_agent",
    config: { agent: { provider: "claude", model: "claude-test", reasoning_effort: "max" } },
  };

  test("the stored override names provider and model only, dropping an earlier effort", () => {
    assert.deepEqual(handoffOverride(null, "codex", null), { provider: "codex", model: null });
    assert.deepEqual(
      handoffOverride(
        { provider: "claude", reasoning_effort: null, timeout_ms: 1000 },
        "codex",
        "gpt-test",
      ),
      { provider: "codex", model: "gpt-test", timeout_ms: 1000 },
    );
  });

  test("with derivation on, the new provider gets a derived effort, not the old step's and not a forced null", () => {
    const run = {
      agent_provider: "claude",
      profile: "DEEP",
      agent_configuration: configWithDerivation("auto"),
    };
    const resolved = resolveStepAgent(run, {
      ...step,
      agent_override: handoffOverride({ reasoning_effort: null }, "codex", null),
    })!;
    assert.equal(resolved.provider, "codex");
    assert.equal(resolved.reasoning_effort, "high");
    assert.match(resolved.field_sources!.reasoning_effort!, /^auto: profile DEEP\/coding_agent/);
    // Cursor has no effort control: nothing is derived and nothing throws.
    const cursor = resolveStepAgent(run, {
      ...step,
      agent_override: handoffOverride(null, "cursor", null),
    })!;
    assert.equal(cursor.reasoning_effort, undefined);
  });

  test("with derivation off, the new provider's own default applies and the old step's effort does not leak", () => {
    const doc = configWithDerivation(undefined);
    const run = { agent_provider: "claude", profile: "DEEP", agent_configuration: doc };
    const override = handoffOverride(null, "codex", null);
    assert.equal(
      resolveStepAgent(run, { ...step, agent_override: override })!.reasoning_effort,
      undefined,
    );
    doc.providers.codex.defaults.reasoning_effort = "low";
    const resolved = resolveStepAgent(run, { ...step, agent_override: override })!;
    assert.equal(resolved.reasoning_effort, "low");
    assert.notEqual(resolved.field_sources!.reasoning_effort, "step");
  });
});
