import {
  agentConfigurationView,
  patchAgentProvider,
  previewAgentConfiguration,
} from "../agentConfiguration.ts";
import { saveDefaultProvider } from "../../agent/configurationStore.ts";
import { clearKafkaCookie, kafkaStatus, setKafkaCookie } from "../../integrations/kafka.ts";
import { clearVaultToken, setVaultToken, vaultStatus } from "../../integrations/vault.ts";
import { HttpError } from "../../http/error.ts";
import { positiveId as num } from "../../http/params.ts";
import {
  clearOperatorSettings,
  operatorHistory,
  operatorView,
  rollbackOperatorSettings,
  saveOperatorSettings,
} from "../../platform/operatorSettings.ts";
import { audit, auditTrail, requireAdmin } from "../../authz/access.ts";
import { confirmPassword, requireRecentAuth } from "../../auth/reauth.ts";
import { SENSITIVE_KEYS } from "../../platform/operatorPolicy.ts";
import { notifyWebhookStatus, setNotifyWebhook } from "../../platform/notifyWebhook.ts";
import { listUsers, createUser, setActive, setPassword, setRole } from "../../auth/users.ts";
import { parseBody } from "../../http/validate.ts";
import {
  CookieBody,
  CreateUserBody,
  PasswordBody,
  SetActiveBody,
  SetRoleBody,
  TokenBody,
} from "../../http/schemas.ts";
import type { Route } from "./types.ts";

export const adminRoutes: Route[] = [
  // Vault (QC): pasted token; agents see key names and presence, never values
  [
    "GET",
    /^\/api\/integrations\/vault$/,
    ({ url }) => vaultStatus(url.searchParams.get("check") === "1"),
  ],
  [
    "POST",
    /^\/api\/integrations\/vault\/token$/,
    ({ body }) => setVaultToken(parseBody(TokenBody, body).token),
  ],
  ["POST", /^\/api\/integrations\/vault\/logout$/, () => clearVaultToken()],
  // Kafka UI (QC): pasted session cookie, GET-only client
  [
    "GET",
    /^\/api\/integrations\/kafka$/,
    ({ url }) => kafkaStatus(url.searchParams.get("check") === "1"),
  ],
  [
    "POST",
    /^\/api\/integrations\/kafka\/cookie$/,
    ({ body }) => setKafkaCookie(parseBody(CookieBody, body).cookie),
  ],
  ["POST", /^\/api\/integrations\/kafka\/logout$/, () => clearKafkaCookie()],

  ["GET", /^\/api\/users$/, ({ actor }) => (requireAdmin(actor), listUsers())],
  [
    "POST",
    /^\/api\/users$/,
    async ({ body, actor }) => {
      requireAdmin(actor);
      const user = await createUser(parseBody(CreateUserBody, body));
      await audit(actor.id, "user.create", "user", String(user.id), { role: user.role });
      return user;
    },
  ],
  [
    "POST",
    /^\/api\/users\/(\d+)\/password$/,
    async ({ p, body, actor }) => (
      requireAdmin(actor),
      await setPassword(num(p[0]), parseBody(PasswordBody, body).password),
      await audit(actor.id, "user.password.reset", "user", p[0]),
      { ok: true }
    ),
  ],
  [
    "POST",
    /^\/api\/users\/(\d+)\/role$/,
    async ({ p, body, actor }) => {
      requireAdmin(actor);
      const { role } = parseBody(SetRoleBody, body);
      if (num(p[0]) === actor.id) throw new HttpError(400, "you cannot change your own role");
      const change = await setRole(num(p[0]), role);
      await audit(actor.id, "user.role.change", "user", p[0], change);
      return { ok: true, ...change };
    },
  ],
  ["GET", /^\/api\/settings\/operator$/, ({ actor }) => (requireAdmin(actor), operatorView())],
  [
    "GET",
    /^\/api\/settings\/agents$/,
    ({ actor }) => (requireAdmin(actor), agentConfigurationView()),
  ],
  [
    "POST",
    /^\/api\/settings\/agents\/provider$/,
    ({ actor, body }) => (requireAdmin(actor), patchAgentProvider(body)),
  ],
  [
    "PATCH",
    /^\/api\/settings\/agents\/provider$/,
    ({ actor, body }) => (requireAdmin(actor), patchAgentProvider(body)),
  ],
  [
    "POST",
    /^\/api\/settings\/agents\/default$/,
    async ({ actor, body }) => {
      requireAdmin(actor);
      await saveDefaultProvider(body);
      return agentConfigurationView();
    },
  ],
  [
    "POST",
    /^\/api\/settings\/agents\/preview$/,
    ({ actor, body }) => (requireAdmin(actor), previewAgentConfiguration(body)),
  ],
  [
    "POST",
    /^\/api\/settings\/operator$/,
    async ({ body, actor }) => {
      requireAdmin(actor);
      // Redirecting integrations, providers, budgets and routing needs the password again (auth/reauth.ts).
      const view = await saveOperatorSettings(body ?? {}, actor.id, async (keys) => {
        if (keys.some((k) => (SENSITIVE_KEYS as readonly string[]).includes(k)))
          await requireRecentAuth(actor);
      });
      // What changed, before and after (policy values only), instead of the whole request body.
      await audit(actor.id, "settings.operator.update", "settings", "operator", view.change);
      return view;
    },
  ],
  [
    "POST",
    /^\/api\/settings\/operator\/clear$/,
    async ({ actor }) => {
      requireAdmin(actor);
      await requireRecentAuth(actor);
      const view = await clearOperatorSettings(actor.id);
      await audit(actor.id, "settings.operator.clear", "settings", "operator", view.change);
      return view;
    },
  ],
  [
    "GET",
    /^\/api\/settings\/operator\/history$/,
    ({ actor, url }) => (
      requireAdmin(actor),
      operatorHistory(Number(url.searchParams.get("limit") ?? 30))
    ),
  ],
  [
    "POST",
    /^\/api\/settings\/operator\/rollback$/,
    async ({ actor, body }) => {
      requireAdmin(actor);
      const version = Number(body.version);
      if (!Number.isSafeInteger(version) || version < 1)
        throw new HttpError(400, "version is required");
      await requireRecentAuth(actor);
      const view = await rollbackOperatorSettings(version, actor.id);
      await audit(actor.id, "settings.operator.rollback", "settings", "operator", {
        from_version: version,
        ...view.change,
      });
      return view;
    },
  ],
  // Any signed-in user proves their password again; sensitive changes accept the session for the next 10 minutes.
  [
    "POST",
    /^\/api\/account\/confirm-password$/,
    ({ actor, body }) => confirmPassword(actor, body.password),
  ],
  // Chat notification webhook: a credential. Only "configured or not" is ever returned.
  [
    "GET",
    /^\/api\/settings\/notify-webhook$/,
    ({ actor }) => (requireAdmin(actor), notifyWebhookStatus()),
  ],
  [
    "POST",
    /^\/api\/settings\/notify-webhook$/,
    async ({ actor, body }) => {
      requireAdmin(actor);
      await requireRecentAuth(actor);
      const status = await setNotifyWebhook(body.url);
      await audit(actor.id, "settings.notify_webhook.update", "settings", "notify_webhook", {
        configured: status.configured,
      });
      return status;
    },
  ],
  // Who changed what: the audit trail, newest first. Administrators only; values recorded are policy, never secrets.
  [
    "GET",
    /^\/api\/admin\/audit$/,
    async ({ actor, url }) => {
      requireAdmin(actor);
      const limit = Math.max(1, Math.min(200, Number(url.searchParams.get("limit") ?? 50) || 50));
      const before = Number(url.searchParams.get("before") ?? 0);
      const prefix = String(url.searchParams.get("action") ?? "").replace(/[^a-z0-9_.]/gi, "");
      return auditTrail({
        before: Number.isSafeInteger(before) && before > 0 ? before : 0,
        actionPrefix: prefix,
        limit,
      });
    },
  ],
  [
    "POST",
    /^\/api\/users\/(\d+)\/active$/,
    async ({ p, body, actor }) => {
      requireAdmin(actor);
      const { active } = parseBody(SetActiveBody, body);
      if (num(p[0]) === actor.id && !active)
        throw new HttpError(400, "you cannot deactivate yourself");
      await setActive(num(p[0]), active);
      await audit(actor.id, active ? "user.activate" : "user.deactivate", "user", p[0]);
      return { ok: true };
    },
  ],
];
