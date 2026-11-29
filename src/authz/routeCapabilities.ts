import type { Capability } from "./roles.ts";

/**
 * Route families a role must hold a capability for. Checked once, before the handler, for the signed-in user; the
 * handlers keep their own ownership checks. "write" = every method but GET.
 */
const TABLE: Array<[path: RegExp, methods: "any" | "write", capability: Capability]> = [
  [/^\/api\/prod-errors(\/|$)/, "any", "observability"],
  [/^\/api\/bug-hunts(\/|$)/, "any", "qc.tools"],
  [/^\/api\/analytics(\/|$)/, "any", "insights"],
  [/^\/api\/workflows$/, "write", "workflows.edit"],
  [/^\/api\/workflows\/[^/]+\/(clone|promote|draft|publish|archive)$/, "write", "workflows.edit"],
  [/^\/api\/pull-requests\/\d+\/(merge|close)$/, "write", "pr.merge"],
  [/^\/api\/runs\/\d+\/steps\/[^/]+\/(approve|reject)$/, "write", "runs.approve"],
];

export function capabilityForRoute(method: string, path: string): Capability | null {
  for (const [pattern, methods, capability] of TABLE)
    if ((methods === "any" || method !== "GET") && pattern.test(path)) return capability;
  return null;
}
