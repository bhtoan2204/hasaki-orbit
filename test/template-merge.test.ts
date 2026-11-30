import { test } from "node:test";
import assert from "node:assert/strict";
import { mergeTemplateSpec } from "../src/workflow/definitions.ts";
import {
  FallbackPolicy,
  StepAgentConfig,
  fallbackPolicy,
  resolveStepAgent,
} from "../src/agent/stepAgent.ts";
import { validateSpec } from "../src/workflow/graph.ts";
import { TEMPLATES } from "../src/workflow/templates.ts";

test("mergeTemplateSpec applies template changes and keeps local edits", () => {
  const base = {
    a: 1,
    b: 1,
    steps: [
      { key: "x", v: 1 },
      { key: "y", v: 1 },
      { key: "gone", v: 1 },
    ],
  };
  const ours = {
    a: 2,
    b: 1,
    steps: [
      { key: "x", v: 1, ui: { x: 5, y: 5 } },
      { key: "mine", v: 1 },
    ],
  };
  const theirs = {
    a: 3,
    b: 4,
    steps: [
      { key: "x", v: 2 },
      { key: "y", v: 2 },
      { key: "gone", v: 1 },
      { key: "new", v: 1 },
    ],
  };
  assert.deepEqual(mergeTemplateSpec(base, ours, theirs), {
    a: 2,
    b: 4,
    steps: [
      { key: "x", v: 2, ui: { x: 5, y: 5 } },
      { key: "new", v: 1 },
      { key: "mine", v: 1 },
    ],
  });
  assert.deepEqual(mergeTemplateSpec(base, base, theirs), theirs);
});

test("a fallback list saved while a since-removed provider existed is read without it", () => {
  assert.deepEqual(
    FallbackPolicy.parse({ providers: ["claude", "codex", "cursor", "antigravity"] }).providers,
    ["claude", "codex", "cursor"],
  );
  // Nothing left: the default list, not an invalid empty one.
  assert.deepEqual(FallbackPolicy.parse({ providers: ["antigravity"] }).providers, [
    "claude",
    "codex",
    "cursor",
  ]);
  // Only retired names are forgiven: a typo, an empty list and a duplicate are still errors.
  assert.equal(FallbackPolicy.safeParse({ providers: ["claude", "gemini"] }).success, false);
  assert.equal(FallbackPolicy.safeParse({ providers: [] }).success, false);
  assert.equal(FallbackPolicy.safeParse({ providers: ["claude", "claude"] }).success, false);
});

test("a template update merges into a definition whose local edit names a removed provider", () => {
  const shipped = TEMPLATES.find((t) => t.key === "feature-implementation")!.spec;
  const base = validateSpec(shipped);
  const edited = structuredClone(base) as {
    steps: Array<{ type: string; config: Record<string, unknown> }>;
  };
  const at = edited.steps.findIndex((s) => s.type === "coding_agent" || s.type === "agent");
  edited.steps[at].config = {
    ...edited.steps[at].config,
    agent: { fallback: { providers: ["claude", "codex", "cursor", "antigravity"] } },
  };
  const update = { ...structuredClone(base), name: `${base.name} (updated)` };

  const merged = validateSpec(mergeTemplateSpec(base, edited, update));
  assert.equal(merged.name, update.name, "the template change is applied");
  assert.deepEqual(fallbackPolicy(merged.steps[at]).providers, ["claude", "codex", "cursor"]);
});

test("a template update merges into a definition whose local edit pins a removed provider", () => {
  const shipped = TEMPLATES.find((t) => t.key === "feature-implementation")!.spec;
  const base = validateSpec(shipped);
  const edited = structuredClone(base) as {
    steps: Array<{ type: string; config: Record<string, unknown> }>;
  };
  const at = edited.steps.findIndex((s) => s.type === "coding_agent" || s.type === "agent");
  edited.steps[at].config = {
    ...edited.steps[at].config,
    agent: {
      provider: "antigravity",
      model: "gemini-3-pro",
      reasoning_effort: "high",
      max_turns: 40,
    },
  };
  const update = { ...structuredClone(base), name: `${base.name} (updated)` };

  const merged = validateSpec(mergeTemplateSpec(base, edited, update));
  assert.equal(merged.name, update.name, "the template change is applied");
  const agent = resolveStepAgent({ agent_provider: "claude" }, merged.steps[at]);
  assert.equal(agent?.provider, "claude");
  assert.equal(agent?.max_turns, 40);
  assert.equal(StepAgentConfig.safeParse({ provider: "gemini" }).success, false);
});
