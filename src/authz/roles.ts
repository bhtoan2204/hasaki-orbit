import { config } from "../config.ts";
import { one, pool } from "../db/pool.ts";
import { HttpError } from "../http/error.ts";

/**
 * Roles and what each may do. An administrator may do everything and manages users, settings and repository grants;
 * the other roles get the capabilities of DEFAULT_MATRIX unless an administrator changed a cell on the Settings page
 * (operator setting `roles`, versioned and audited like every other setting).
 *
 * A capability limits what a person AND the agent working for them may do: it is checked where a run is created,
 * where a step starts and where a tool is called, for the owner of the run. Repository access is separate
 * (src/repos/access.ts): a role never grants a repository.
 */
export const ROLES = ["admin", "dev", "tester", "ba"] as const;
export type Role = (typeof ROLES)[number];
export type AssignableRole = Exclude<Role, "admin">;
export const ASSIGNABLE_ROLES = [
  "dev",
  "tester",
  "ba",
] as const satisfies readonly AssignableRole[];

export const CAPABILITIES = [
  /** Start workflows that only read: work item analysis, bug and incident investigation. */
  "workflows.readonly",
  /** Start workflows that change code; the agent may edit, push and open pull requests. */
  "workflows.coding",
  /** Merge or close pull requests, merge into the QC release branch. */
  "pr.merge",
  /** Bug hunt, reproduction, HTTP calls and database queries against QC. */
  "qc.tools",
  /** Production errors, Splunk and SigNoz. */
  "observability",
  /** Operations that change a system: ArgoCD restart, Vault write, Kafka publish. */
  "ops.write",
  /** Create and change workflow definitions. */
  "workflows.edit",
  /** The Insights dashboards. */
  "insights",
  /** Approve or reject the approval steps of one's own runs (an administrator may always decide for someone). */
  "runs.approve",
] as const;
export type Capability = (typeof CAPABILITIES)[number];

const grant = (...caps: Capability[]) =>
  Object.fromEntries(CAPABILITIES.map((c) => [c, caps.includes(c)])) as Record<Capability, boolean>;

export const DEFAULT_MATRIX: Record<AssignableRole, Record<Capability, boolean>> = {
  dev: grant(
    "workflows.readonly",
    "workflows.coding",
    "pr.merge",
    "qc.tools",
    "observability",
    "ops.write",
    "runs.approve",
  ),
  tester: grant("workflows.readonly", "qc.tools", "observability"),
  ba: grant("workflows.readonly"),
};

/** Stored rows may carry a role this version does not know (the former "member"): they are developers. */
export function parseRole(value: unknown): Role {
  return (ROLES as readonly string[]).includes(String(value)) ? (value as Role) : "dev";
}

export function can(given: Role, capability: Capability): boolean {
  // A session cached before the roles migration may still say "member".
  const role = parseRole(given);
  if (role === "admin") return true;
  return config.roles?.[role]?.[capability] ?? DEFAULT_MATRIX[role][capability];
}

/** The matrix in force (defaults overlaid with the saved cells), as the Settings page edits it. */
export function roleMatrix(): Record<AssignableRole, Record<Capability, boolean>> {
  return Object.fromEntries(
    ASSIGNABLE_ROLES.map((role) => [
      role,
      Object.fromEntries(CAPABILITIES.map((c) => [c, can(role, c)])),
    ]),
  ) as Record<AssignableRole, Record<Capability, boolean>>;
}

export const capabilitiesOf = (role: Role) => CAPABILITIES.filter((c) => can(role, c));

const DENIED: Record<Capability, string> = {
  "workflows.readonly": "start workflows",
  "workflows.coding": "run workflows that change code",
  "pr.merge": "merge or close pull requests",
  "qc.tools": "use the QC tools (bug hunt, QC HTTP and database)",
  observability: "use production errors, Splunk or SigNoz",
  "ops.write": "run operations that change ArgoCD, Vault or Kafka",
  "workflows.edit": "change workflow definitions",
  insights: "open Insights",
  "runs.approve": "approve or reject steps",
};
export const denied = (role: Role, capability: Capability) =>
  `Your role (${role}) may not ${DENIED[capability]}. An administrator can change this in Settings → Roles.`;

export function requireCapability(actor: { role: Role }, capability: Capability) {
  if (!can(actor.role, capability)) throw new HttpError(403, denied(actor.role, capability));
}

/** The role a user has right now. Runs, steps and tool calls are checked for the run owner, not for a session. */
const roles = new Map<number, { role: Role; at: number }>();
export async function roleOfUser(userId: number): Promise<Role> {
  const hit = roles.get(userId);
  if (hit && Date.now() - hit.at < 10_000) return hit.role;
  const row = await one<{ role: string }>(pool, "SELECT role FROM users WHERE id = $1", [userId]);
  if (!row) throw new HttpError(404, "user not found");
  const role = parseRole(row.role);
  if (roles.size > 5000) roles.clear();
  roles.set(userId, { role, at: Date.now() });
  return role;
}
export const forgetRole = (userId?: number) =>
  userId == null ? roles.clear() : void roles.delete(userId);

/** Throws with the message a person can act on; `as` picks the error type the caller's layer reports. */
export async function requireUserCapability(userId: number, capability: Capability) {
  const role = await roleOfUser(userId);
  if (!can(role, capability)) throw new HttpError(403, denied(role, capability));
}
