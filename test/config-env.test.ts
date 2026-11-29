import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { childEnv } from "../src/platform/childEnv.ts";

const CONFIG = join(import.meta.dirname, "..", "src", "config.ts");

/** Loads src/config.ts in a fresh process with exactly this environment and returns what `expr` evaluates to. */
function invocation(env: Record<string, string>, expr: string, live = false) {
  const dir = mkdtempSync(join(tmpdir(), "config-env-"));
  const file = join(dir, "config.json");
  writeFileSync(
    file,
    JSON.stringify({ dataDir: join(dir, "data"), reposRoot: join(dir, "repos") }),
  );
  return {
    args: [
      "--disable-warning=ExperimentalWarning",
      "--input-type=module",
      "-e",
      `const { config } = await import(${JSON.stringify(CONFIG)}); console.log(JSON.stringify(${expr}));`,
    ],
    env: {
      PATH: process.env.PATH ?? "",
      HOME: dir,
      DATABASE_URL: "postgres://u:p@localhost/db",
      PLATFORM_CONFIG: file,
      ...(live ? {} : { PLATFORM_TEST: "1" }),
      ...env,
    },
  };
}
function load(env: Record<string, string>, expr: string, live = false) {
  const i = invocation(env, expr, live);
  const run = spawnSync(process.execPath, i.args, { encoding: "utf8", env: i.env });
  return { status: run.status, out: run.stdout.trim(), err: run.stderr };
}
/** The same load without blocking: a matrix of cases starts a process each and they run side by side. */
function loadAsync(env: Record<string, string>, expr: string) {
  const i = invocation(env, expr);
  return new Promise<{ status: number | null; out: string; err: string }>((resolve, reject) => {
    const child = spawn(process.execPath, i.args, { env: i.env });
    let out = "";
    let err = "";
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (err += d));
    child.on("error", reject);
    child.on("close", (status) => resolve({ status, out: out.trim(), err }));
  });
}

test("boolean flags accept 1/true/yes/on and 0/false/no/off in any case", async () => {
  const cases: Array<{ name: string; path: string; value: string; expected: string }> = [];
  for (const [name, path] of [
    // Set by the worker for a provider's bridge process only (bridgeCapabilityEnv), never by an operator.
    ["PLATFORM_BRIDGE_CODEACT", "config.codeAct.enabled"],
    ["PLATFORM_BRIDGE_LSP", "config.lsp.enabled"],
    ["SHARED_RESULTS_PROD_ERRORS", "config.sharedResults.prodErrors"],
  ] as const) {
    for (const value of ["1", "true", "TRUE", "Yes", "on"])
      cases.push({ name, path, value, expected: "true" });
    for (const value of ["0", "false", "No", "OFF"])
      cases.push({ name, path, value, expected: "false" });
  }
  // 27 fresh processes: a few at a time instead of one after another.
  let next = 0;
  await Promise.all(
    Array.from({ length: 8 }, async () => {
      for (let c = cases[next++]; c; c = cases[next++])
        assert.equal(
          (await loadAsync({ [c.name]: c.value }, c.path)).out,
          c.expected,
          `${c.name}=${c.value}`,
        );
    }),
  );
});

test("feature switches are administrator settings: their old environment variables are not read", () => {
  for (const [name, path] of [
    ["EFFORT_DERIVATION_ENABLED", "config.agent.effortDerivation.enabled"],
    ["CODEACT_ENABLED", "config.codeAct.enabled"],
    ["LSP_ENABLED", "config.lsp.enabled"],
    ["RADAR_ENABLED", "config.radar.enabled"],
    ["RETRIEVAL_SEMANTIC_ENABLED", "config.retrieval.semantic.enabled"],
  ] as const) {
    const unset = load({}, path).out;
    assert.match(unset, /^(true|false)$/, name);
    assert.equal(load({ [name]: unset === "true" ? "0" : "1" }, path).out, unset, name);
  }
});

test("an unrecognised boolean keeps the default and warns", () => {
  const r = load({ PLATFORM_BRIDGE_CODEACT: "maybe" }, "config.codeAct.enabled");
  assert.equal(r.out, "false");
  assert.match(r.err, /Ignoring PLATFORM_BRIDGE_CODEACT="maybe"/);
});

test("PORT is validated at startup instead of becoming NaN", () => {
  assert.equal(load({ PORT: "4600" }, "config.port").out, "4600");
  assert.equal(load({}, "config.port").out, "4545");
  for (const bad of ["abc", "0", "70000", "45.5"]) {
    const r = load({ PORT: bad }, "config.port");
    assert.notEqual(r.status, 0, bad);
    assert.match(r.err, /PORT must be an integer from 1 to 65535/);
  }
});

test("ANALYTICS_TIMEOUT_MS must be a positive integer", () => {
  assert.equal(load({ ANALYTICS_TIMEOUT_MS: "5000" }, "config.analytics.timeoutMs").out, "5000");
  assert.notEqual(load({ ANALYTICS_TIMEOUT_MS: "soon" }, "config.analytics.timeoutMs").status, 0);
});

test("CURSOR_AGENT_TIMEOUT_MS falls back to 45 minutes with a warning when it is not a positive integer", () => {
  assert.equal(load({}, "config.agent.cursorTimeoutMs").out, String(45 * 60_000));
  assert.equal(
    load({ CURSOR_AGENT_TIMEOUT_MS: "1000" }, "config.agent.cursorTimeoutMs").out,
    "1000",
  );
  for (const bad of ["abc", "0", "-5"]) {
    const r = load({ CURSOR_AGENT_TIMEOUT_MS: bad }, "config.agent.cursorTimeoutMs");
    assert.equal(r.out, String(45 * 60_000), bad);
    assert.match(r.err, /CURSOR_AGENT_TIMEOUT_MS/);
  }
});

test("environment variables map to named config fields", () => {
  const r = load(
    {
      HOST: "0.0.0.0",
      SESSION_CACHE_MS: "0",
      COOKIE_SECURE: "1",
      HASAKI_WORK_CHROME_PROFILE: "existing",
      TRACE_MIN_LEVEL: "debug",
    },
    "[config.server.host, config.server.sessionCacheMs, config.server.cookieSecure, config.hasakiWorkBrowser.chromeProfile, config.trace.minLevel]",
  );
  assert.deepEqual(JSON.parse(r.out), ["0.0.0.0", "0", "1", "existing", "debug"]);
  assert.deepEqual(
    JSON.parse(load({}, "[config.server.host, config.hasakiWorkBrowser.chromeProfile]").out),
    [null, null],
  );
});

test("the executable overrides win over config.json, and one field holds the result", () => {
  const r = load(
    { CLAUDE_CODE_EXECUTABLE: "/opt/claude", CURSOR_AGENT_BIN: "/opt/cursor" },
    "[config.agent.claudeBin, config.agent.cursorBin]",
  );
  assert.deepEqual(JSON.parse(r.out), ["/opt/claude", "/opt/cursor"]);
});

test("company endpoints are empty without .env and come from the environment", () => {
  const empty = load(
    {},
    "[config.argocd.baseUrl, config.vault.baseUrl, config.kafka.baseUrl, config.splunk.baseUrl, config.hasakiWork.apiUrl, config.fileBaseUrl, config.bitbucket.workspace, config.qcHttp.productionDomains]",
  );
  assert.deepEqual(JSON.parse(empty.out), ["", "", "", "", "", "", "", []]);
  const set = load(
    {
      ARGOCD_BASE_URL: "https://argocd.example.test",
      PRODUCTION_DOMAINS: "Example.COM, shop.example.com",
      BITBUCKET_WORKSPACE: "team",
    },
    "[config.argocd.baseUrl, config.qcHttp.productionDomains, config.bitbucket.workspace]",
  );
  assert.deepEqual(JSON.parse(set.out), [
    "https://argocd.example.test",
    ["example.com", "shop.example.com"],
    "team",
  ]);
});

test("the generated retrieval token is a config field and is not written into process.env", () => {
  const live = load(
    {},
    "[config.retrieval.internalToken.length, process.env.RETRIEVAL_INTERNAL_TOKEN ?? null]",
    true,
  );
  assert.deepEqual(JSON.parse(live.out), [64, null]);
  const explicit = load(
    { RETRIEVAL_INTERNAL_TOKEN: "x".repeat(40) },
    "config.retrieval.internalToken",
    true,
  );
  assert.equal(JSON.parse(explicit.out), "x".repeat(40));
});

test("child processes do not inherit the platform's own secrets", () => {
  const out = childEnv({
    PATH: "/bin",
    AUTH_SECRET: "s",
    AUTH_SECRET_PREVIOUS: "p",
    AUTH_CIPHERTEXT_FORMAT: "v2",
    DATABASE_URL: "postgres://x",
    RETRIEVAL_INTERNAL_TOKEN: "t",
    PLATFORM_GIT_TOKEN: "g",
    TEST_DATABASE_URL: "postgres://t",
    OPENAI_API_KEY: "k",
  });
  assert.deepEqual(out, { PATH: "/bin", OPENAI_API_KEY: "k" });
});

test("shared results: both flags default off, each is its own switch, and the TTLs are validated integers", () => {
  const flags = "[config.sharedResults.prodErrors, config.sharedResults.codeAssessment]";
  assert.equal(load({}, flags).out, "[false,false]", "off unless asked: behaviour as before");
  assert.equal(load({ SHARED_RESULTS_PROD_ERRORS: "true" }, flags).out, "[true,false]");
  assert.equal(load({ SHARED_RESULTS_CODE_ASSESSMENT: "on" }, flags).out, "[false,true]");
  assert.equal(
    load({ SHARED_RESULTS_PROD_ERRORS: "no", SHARED_RESULTS_CODE_ASSESSMENT: "0" }, flags).out,
    "[false,false]",
  );
  assert.equal(
    load({}, "config.sharedResults.ttl").out,
    JSON.stringify({ runtimeRcaHours: 24, bugHuntDays: 30, codeAssessmentDays: 30 }),
  );
  assert.equal(
    load(
      {
        SHARED_RESULTS_TTL_RCA_HOURS: "6",
        SHARED_RESULTS_TTL_BUG_HUNT_DAYS: "7",
        SHARED_RESULTS_TTL_CODE_ASSESSMENT_DAYS: "14",
      },
      "config.sharedResults.ttl",
    ).out,
    JSON.stringify({ runtimeRcaHours: 6, bugHuntDays: 7, codeAssessmentDays: 14 }),
  );
  for (const bad of ["abc", "0", "-3", "2.5"])
    assert.notEqual(load({ SHARED_RESULTS_TTL_RCA_HOURS: bad }, "1").status, 0, bad);
});
