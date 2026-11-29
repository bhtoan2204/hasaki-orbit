import { test } from "node:test";
import assert from "node:assert/strict";
import { config } from "../src/config.ts";
import { claudeEnvironmentFor, parseClaudeToken, withoutSecret } from "../src/agent/claudeAuth.ts";
import { isolatedEnvironment } from "../src/agent/isolation.ts";
import { redactSecrets } from "../src/integrations/redact.ts";

const USER_TOKEN = "sk-ant-oat01-" + "u".repeat(48);
const WORKER_TOKEN = "sk-ant-oat01-" + "w".repeat(48);

test("only a Claude Code subscription token is accepted; an API key is refused", () => {
  assert.equal(parseClaudeToken(`  ${USER_TOKEN}\n`), USER_TOKEN);
  assert.throws(() => parseClaudeToken(""), /required/);
  assert.throws(() => parseClaudeToken("sk-ant-api03-" + "a".repeat(40)), /API key/);
  assert.throws(() => parseClaudeToken("ghp_abcdefghijklmnopqrstuvwxyz"), /setup-token/);
  assert.throws(() => parseClaudeToken(`${USER_TOKEN} extra`), /setup-token/);
});

test("a user's token replaces the worker's; with no login the worker's token is not passed either", () => {
  const base = { PATH: "/bin", CLAUDE_CODE_OAUTH_TOKEN: WORKER_TOKEN, ANTHROPIC_API_KEY: "sk-x" };
  const own = claudeEnvironmentFor({ source: "user", userId: 7, token: USER_TOKEN }, base);
  assert.equal(own.CLAUDE_CODE_OAUTH_TOKEN, USER_TOKEN);
  assert.equal(own.ANTHROPIC_API_KEY, undefined);
  assert.equal(own.CLAUDE_CODE_SUBPROCESS_ENV_SCRUB, "1");
  assert.equal(claudeEnvironmentFor({ source: "none" }, base).CLAUDE_CODE_OAUTH_TOKEN, undefined);
  assert.equal(
    claudeEnvironmentFor({ source: "worker" }, base).CLAUDE_CODE_OAUTH_TOKEN,
    WORKER_TOKEN,
  );
});

test("the subprocess credential scrub can be switched off by the operator", () => {
  const before = config.agent.claudeSubprocessEnvScrub;
  config.agent.claudeSubprocessEnvScrub = false;
  try {
    const env = claudeEnvironmentFor({ source: "user", userId: 7, token: USER_TOKEN }, {});
    assert.equal(env.CLAUDE_CODE_SUBPROCESS_ENV_SCRUB, undefined);
  } finally {
    config.agent.claudeSubprocessEnvScrub = before;
  }
});

test("the sandbox receives the owner's token, never the worker's, once a login is given", () => {
  const base = { PATH: "/bin", CLAUDE_CODE_OAUTH_TOKEN: WORKER_TOKEN };
  assert.equal(
    isolatedEnvironment("claude", {}, base, { CLAUDE_CODE_OAUTH_TOKEN: USER_TOKEN })
      .CLAUDE_CODE_OAUTH_TOKEN,
    USER_TOKEN,
  );
  assert.equal(
    isolatedEnvironment("claude", {}, base, { CLAUDE_CODE_OAUTH_TOKEN: undefined })
      .CLAUDE_CODE_OAUTH_TOKEN,
    undefined,
  );
  // A token offered as ordinary extra environment is still refused: only the explicit login passes.
  assert.equal(
    isolatedEnvironment("claude", { CLAUDE_CODE_OAUTH_TOKEN: USER_TOKEN }, { PATH: "/bin" }, {})
      .CLAUDE_CODE_OAUTH_TOKEN,
    undefined,
  );
  assert.equal(
    isolatedEnvironment("codex", {}, base, { CLAUDE_CODE_OAUTH_TOKEN: USER_TOKEN })
      .CLAUDE_CODE_OAUTH_TOKEN,
    undefined,
  );
});

test("a token an agent printed is removed from what a session reports, at any depth", () => {
  const msg = {
    type: "user",
    message: {
      content: [
        { type: "tool_result", content: `CLAUDE_CODE_OAUTH_TOKEN=${USER_TOKEN}\nPATH=/bin` },
      ],
    },
    untouched: { n: 1 },
  };
  const clean = withoutSecret(msg, USER_TOKEN);
  assert.doesNotMatch(JSON.stringify(clean), /sk-ant-oat01/);
  assert.match(clean.message.content[0].content, /<claude-token>/);
  assert.equal(clean.untouched, msg.untouched, "parts without the secret are not copied");
  const same = { a: ["x", { b: "y" }] };
  assert.equal(withoutSecret(same, USER_TOKEN), same);
  assert.equal(withoutSecret(same, null), same);
});

test("Anthropic credentials are masked by the general log redaction", () => {
  const out = redactSecrets(`auth failed for ${USER_TOKEN} and sk-ant-api03-${"k".repeat(40)}`);
  assert.doesNotMatch(out, /sk-ant-/);
  assert.match(out, /<anthropic-token>/);
});
