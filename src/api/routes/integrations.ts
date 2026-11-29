import {
  createBinding,
  disconnect as disconnectTelegram,
  savePreferences,
} from "../../telegram/store.ts";
import {
  listChatPolicies,
  ownerAutonomySummary,
  revokeChatPolicy,
  saveChatPolicy,
  type ChatPolicyInput,
} from "../../chat/autonomy.ts";
import {
  bitbucketStatus,
  clearBitbucket,
  clearGithub,
  clearGitlab,
  clearTelegram,
  githubStatus,
  gitlabStatus,
  setGitlab,
  setGitlabSshKey,
  testGitlab,
  setBitbucket,
  setGithub,
  setTelegram,
  setTelegramMode,
  setTelegramDestination,
  telegramChats,
  telegramStatus,
  testTelegram,
} from "../../integrations/accounts.ts";
import { addGitlabInstance, removeGitlabInstance } from "../../platform/operatorSettings.ts";
import { claudeStatus, clearClaudeToken, setClaudeToken } from "../../agent/claudeAuth.ts";
import { invalidateSharedAgentHealth } from "../../agent/health.ts";
import {
  clearProviderCredential,
  CONNECTABLE,
  isConnectable,
  providerStatus,
  setProviderCredential,
} from "../../agent/providerAuth.ts";
import { resetProviderProbeCaches } from "../../agent/providerProbes.ts";
import { HttpError } from "../../http/error.ts";
import { audit, requireAdmin } from "../../authz/access.ts";
import {
  backgroundGitStatus,
  setBackgroundGit,
  workspaceRepositories,
} from "../../repos/backgroundGit.ts";
import { parseBody } from "../../http/validate.ts";
import { BitbucketBody, GithubBody, GitlabBody, GitlabSshKeyBody } from "../../http/schemas.ts";
import type { Route } from "./types.ts";

const connectable = (id: string) => {
  if (!isConnectable(id)) throw new HttpError(404, "not found");
  return id;
};

export const integrationsRoutes: Route[] = [
  // Each user's own Codex / Cursor / Copilot credential (agent/providerAuth.ts): stored encrypted, never returned.
  [
    "GET",
    /^\/api\/integrations\/providers$/,
    ({ actor }) => Promise.all(CONNECTABLE.map((p) => providerStatus(p, actor.id))),
  ],
  [
    "POST",
    /^\/api\/integrations\/providers\/(codex|cursor|copilot)$/,
    async ({ actor, body, p }) => {
      const provider = connectable(p[0]);
      const status = await setProviderCredential(provider, actor.id, body.credential);
      resetProviderProbeCaches();
      invalidateSharedAgentHealth();
      await audit(actor.id, `integration.${provider}.connect`, "user", String(actor.id));
      return status;
    },
  ],
  [
    "POST",
    /^\/api\/integrations\/providers\/(codex|cursor|copilot)\/clear$/,
    async ({ actor, p }) => {
      const provider = connectable(p[0]);
      const status = await clearProviderCredential(provider, actor.id);
      resetProviderProbeCaches();
      invalidateSharedAgentHealth();
      await audit(actor.id, `integration.${provider}.disconnect`, "user", String(actor.id));
      return status;
    },
  ],
  // Each user's own Claude Code subscription token (claude setup-token). Stored encrypted; never returned, not even
  // masked. Saving or removing it is audited without the value.
  ["GET", /^\/api\/integrations\/claude$/, ({ actor }) => claudeStatus(actor.id)],
  [
    "POST",
    /^\/api\/integrations\/claude$/,
    async ({ actor, body }) => {
      const status = await setClaudeToken(actor.id, body.token);
      invalidateSharedAgentHealth();
      await audit(actor.id, "integration.claude.connect", "user", String(actor.id));
      return status;
    },
  ],
  [
    "POST",
    /^\/api\/integrations\/claude\/clear$/,
    async ({ actor }) => {
      const status = await clearClaudeToken(actor.id);
      invalidateSharedAgentHealth();
      await audit(actor.id, "integration.claude.disconnect", "user", String(actor.id));
      return status;
    },
  ],
  // Telegram + Bitbucket credentials (saved in the platform instead of .env; secrets never returned)
  // The bot is shared by the installation (approvals and answers travel through it): administrators only.
  [
    "GET",
    /^\/api\/integrations\/telegram$/,
    ({ actor }) => telegramStatus(actor.id, actor.role === "admin"),
  ],
  [
    "POST",
    /^\/api\/integrations\/telegram$/,
    async ({ body, actor }) => {
      requireAdmin(actor);
      const status = await setTelegram(body);
      await audit(actor.id, "integration.telegram.bot.set", "installation", "telegram");
      return status;
    },
  ],
  [
    "POST",
    /^\/api\/integrations\/telegram\/mode$/,
    async ({ body, actor }) => {
      requireAdmin(actor);
      const status = await setTelegramMode(body.mode);
      await audit(actor.id, "integration.telegram.mode", "installation", "telegram", {
        mode: String(body.mode),
      });
      return status;
    },
  ],
  ["POST", /^\/api\/integrations\/telegram\/connect$/, ({ actor }) => createBinding(actor.id)],
  [
    "POST",
    /^\/api\/integrations\/telegram\/disconnect$/,
    ({ actor }) => disconnectTelegram(actor.id),
  ],
  [
    "POST",
    /^\/api\/integrations\/telegram\/preferences$/,
    ({ actor, body }) => savePreferences(actor.id, body),
  ],
  [
    "POST",
    /^\/api\/integrations\/telegram\/destination$/,
    ({ body, actor }) =>
      setTelegramDestination(actor.id, String(body.chatId ?? body.chat_id ?? "")),
  ],
  [
    "POST",
    /^\/api\/integrations\/telegram\/chats$/,
    ({ body, actor }) => (requireAdmin(actor), telegramChats(body)),
  ],
  ["POST", /^\/api\/integrations\/telegram\/test$/, ({ actor }) => testTelegram(actor.id)],
  [
    "POST",
    /^\/api\/integrations\/telegram\/clear$/,
    async ({ actor }) => {
      requireAdmin(actor);
      const status = await clearTelegram();
      await audit(actor.id, "integration.telegram.bot.clear", "installation", "telegram");
      return status;
    },
  ],
  // Chat autonomy policies (chat/autonomy.ts): administrators manage global/repository/workflow scopes, every user
  // only their own owner scope. Revocation and pause are immediate.
  [
    "GET",
    /^\/api\/chat\/autonomy\/policies$/,
    async ({ actor }) => ({
      policies: await listChatPolicies(actor),
      summary: await ownerAutonomySummary(actor.id),
    }),
  ],
  [
    "POST",
    /^\/api\/chat\/autonomy\/policies$/,
    ({ actor, body }) => saveChatPolicy(body as unknown as ChatPolicyInput, actor),
  ],
  [
    "POST",
    /^\/api\/chat\/autonomy\/policies\/(\d+)\/revoke$/,
    ({ actor, p }) => revokeChatPolicy(Number(p[0]), actor),
  ],
  // Background Git sync by consent (repos/backgroundGit.ts): the caller's own switch, stored with the caller's secrets.
  ["GET", /^\/api\/integrations\/background-git$/, ({ actor }) => backgroundGitStatus(actor.id)],
  [
    "POST",
    /^\/api\/integrations\/background-git$/,
    ({ actor, body }) => setBackgroundGit(actor.id, body.enabled === true),
  ],
  // The platform workspace on this instance: readable repositories, their checkout state and latest index.
  ["GET", /^\/api\/workspace\/repositories$/, ({ actor }) => workspaceRepositories(actor.id)],
  ["GET", /^\/api\/integrations\/bitbucket$/, ({ actor }) => bitbucketStatus(actor.id)],
  [
    "POST",
    /^\/api\/integrations\/bitbucket$/,
    ({ body, actor }) => setBitbucket(parseBody(BitbucketBody, body), actor.id),
  ],
  ["POST", /^\/api\/integrations\/bitbucket\/clear$/, ({ actor }) => clearBitbucket(actor.id)],
  ["GET", /^\/api\/integrations\/github$/, ({ actor }) => githubStatus(actor.id)],
  [
    "POST",
    /^\/api\/integrations\/github$/,
    ({ body, actor }) => setGithub(parseBody(GithubBody, body), actor.id),
  ],
  ["POST", /^\/api\/integrations\/github\/clear$/, ({ actor }) => clearGithub(actor.id)],
  [
    "GET",
    /^\/api\/integrations\/gitlab$/,
    async ({ actor }) => ({
      ...(await gitlabStatus(actor.id)),
      can_manage: actor.role === "admin",
    }),
  ],
  [
    "POST",
    /^\/api\/integrations\/gitlab\/instances$/,
    async ({ body, actor }) => (
      requireAdmin(actor),
      await addGitlabInstance(body?.host),
      await audit(actor.id, "settings.gitlab.instance.add", "settings", "operator", {
        host: body?.host,
      }),
      gitlabStatus(actor.id)
    ),
  ],
  [
    "POST",
    /^\/api\/integrations\/gitlab\/instances\/remove$/,
    async ({ body, actor }) => (
      requireAdmin(actor),
      await removeGitlabInstance(body?.host),
      await audit(actor.id, "settings.gitlab.instance.remove", "settings", "operator", {
        host: body?.host,
      }),
      gitlabStatus(actor.id)
    ),
  ],
  [
    "POST",
    /^\/api\/integrations\/gitlab$/,
    ({ body, actor }) => setGitlab(parseBody(GitlabBody, body), actor.id),
  ],
  ["POST", /^\/api\/integrations\/gitlab\/test$/, ({ body, actor }) => testGitlab(body, actor.id)],
  [
    "POST",
    /^\/api\/integrations\/gitlab\/ssh-key$/,
    ({ body, actor }) => setGitlabSshKey(parseBody(GitlabSshKeyBody, body), actor.id),
  ],
  [
    "POST",
    /^\/api\/integrations\/gitlab\/clear$/,
    ({ body, actor }) => clearGitlab(body ?? {}, actor.id),
  ],
];
