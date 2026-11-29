import { before, after, test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { promisify } from "node:util";
import { pool, q, one } from "../src/db/pool.ts";
import { config } from "../src/config.ts";
import { createUser } from "../src/auth/users.ts";
import { runReplayProbe } from "../src/eval/replayProbe.ts";

const exec = promisify(execFile);

let probeRepoDir: string;
let selfRepoDir: string;
let baseSha: string;
let fixWithTestSha: string;
let fixNoTestSha: string;
let fixLargeSha: string;
let orphanSha: string;
let definitionVersionId: number;
let ownerId: number;
let workItemSeq = 0;

async function git(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await exec(
    "git",
    [
      "-c",
      "user.name=Probe Test",
      "-c",
      "user.email=probe@example.com",
      "-c",
      "core.hooksPath=/dev/null",
      "-C",
      cwd,
      ...args,
    ],
    { timeout: 10_000 },
  );
  return stdout.trim();
}

async function createSeededRun(opts: {
  title: string;
  description: string;
  profile: string;
  provider?: string;
  status?: string;
  repos?: string[];
  outcome?: Record<string, unknown> | null;
  sourceRevisions?: Record<string, unknown> | null;
  createdAt?: string;
}) {
  workItemSeq++;
  const wi = await one<{ id: number }>(
    pool,
    `INSERT INTO work_items(code, source, title, description)
     VALUES ($1, 'manual', $2, $3) RETURNING id`,
    [`PROBE-${workItemSeq}`, opts.title, opts.description],
  );
  const run = await one<{ id: number }>(
    pool,
    `INSERT INTO workflow_runs(
       definition_version_id, definition_key, work_item_id, owner_id, title, status,
       inputs, graph, allowed_repositories, selected_repositories, branch, profile, agent_provider,
       outcome, source_revisions, created_at, finished_at
     ) VALUES ($1, 'feature', $2, $3, $4, $5, $6, '{"steps":[]}', $7, $7, $8, $9, $10, $11, $12, COALESCE($13::timestamptz, now()), now())
     RETURNING id`,
    [
      definitionVersionId,
      wi!.id,
      ownerId,
      opts.title,
      opts.status ?? "COMPLETED",
      JSON.stringify({ secret_input: "SENSITIVE_INPUT_XYZ" }),
      opts.repos ?? ["probe-app"],
      `probe-branch-${workItemSeq}`,
      opts.profile,
      opts.provider ?? "claude",
      opts.outcome === null ? null : JSON.stringify(opts.outcome),
      opts.sourceRevisions ? JSON.stringify(opts.sourceRevisions) : null,
      opts.createdAt ?? null,
    ],
  );
  return { runId: Number(run!.id), workItemId: Number(wi!.id) };
}

async function addStep(opts: {
  runId: number;
  key: string;
  type: "agent" | "coding_agent" | "command" | "integration";
  position: number;
  config?: Record<string, unknown>;
  output?: Record<string, unknown>;
  approval?: Record<string, unknown> | null;
  effectiveProvider?: string;
  integrationCalls?: Array<Record<string, unknown>>;
  createAttempt?: boolean;
}) {
  const step = await one<{ id: number }>(
    pool,
    `INSERT INTO workflow_steps(run_id, key, type, name, position, config, status, output, approval)
     VALUES ($1, $2, $3, $4, $5, $6, 'COMPLETED', $7, $8) RETURNING id`,
    [
      opts.runId,
      opts.key,
      opts.type,
      opts.key,
      opts.position,
      JSON.stringify(opts.config ?? {}),
      JSON.stringify(opts.output ?? {}),
      opts.approval ? JSON.stringify(opts.approval) : null,
    ],
  );
  let attemptId: number | null = null;
  if (opts.createAttempt || opts.effectiveProvider || opts.integrationCalls) {
    const attempt = await one<{ id: number }>(
      pool,
      `INSERT INTO workflow_step_attempts(step_id, run_id, number, generation, status, effective_agent, metrics)
       VALUES ($1, $2, 1, 1, 'COMPLETED', $3, $4) RETURNING id`,
      [
        step!.id,
        opts.runId,
        JSON.stringify(opts.effectiveProvider ? { provider: opts.effectiveProvider } : {}),
        JSON.stringify(opts.integrationCalls ? { integration_calls: opts.integrationCalls } : {}),
      ],
    );
    attemptId = Number(attempt!.id);
  }
  return { stepId: Number(step!.id), attemptId };
}

before(async () => {
  const user = await createUser({
    username: "probe-owner",
    password: "probe-owner-password",
    role: "admin",
  });
  ownerId = Number(user.id);

  const def = await one<{ id: number }>(
    pool,
    `INSERT INTO workflow_definitions(key, name, description) VALUES ('feature', 'Feature', 'Test')
     ON CONFLICT (key) WHERE owner_id IS NULL DO UPDATE SET name = EXCLUDED.name RETURNING id`,
  );
  const ver = await one<{ id: number }>(
    pool,
    `INSERT INTO workflow_definition_versions(definition_id, version, spec, spec_hash)
     VALUES ($1, 1, '{"steps":[]}', 'probe-spec-hash')
     ON CONFLICT (definition_id, version) DO UPDATE SET spec = EXCLUDED.spec RETURNING id`,
    [def!.id],
  );
  definitionVersionId = Number(ver!.id);

  probeRepoDir = join(config.reposRoot, "probe-app");
  mkdirSync(join(probeRepoDir, "src"), { recursive: true });
  await git(probeRepoDir, ["init", "-b", "main"]);
  writeFileSync(join(probeRepoDir, "src", "app.ts"), "export const v = 1;\n");
  await git(probeRepoDir, ["add", "."]);
  await git(probeRepoDir, ["commit", "-m", "base commit"]);
  baseSha = await git(probeRepoDir, ["rev-parse", "HEAD"]);

  // Branch 1: fix with new test file + source change
  await git(probeRepoDir, ["checkout", "-b", "fix-with-test", baseSha]);
  writeFileSync(join(probeRepoDir, "src", "app.ts"), "export const v = 2;\n");
  writeFileSync(join(probeRepoDir, "src", "app.test.ts"), "export const ok = true;\n");
  await git(probeRepoDir, ["add", "."]);
  await git(probeRepoDir, ["commit", "-m", "fix with test"]);
  fixWithTestSha = await git(probeRepoDir, ["rev-parse", "HEAD"]);

  // Branch 2: fix without test file changes
  await git(probeRepoDir, ["checkout", "-b", "fix-no-test", baseSha]);
  writeFileSync(join(probeRepoDir, "src", "app.ts"), "export const v = 3;\n");
  await git(probeRepoDir, ["add", "."]);
  await git(probeRepoDir, ["commit", "-m", "fix without test"]);
  fixNoTestSha = await git(probeRepoDir, ["rev-parse", "HEAD"]);

  // Branch 3: large diff > 25 files
  await git(probeRepoDir, ["checkout", "-b", "fix-large", baseSha]);
  for (let i = 0; i < 27; i++) {
    writeFileSync(join(probeRepoDir, "src", `f${i}.ts`), `export const n = ${i};\n`);
  }
  await git(probeRepoDir, ["add", "."]);
  await git(probeRepoDir, ["commit", "-m", "large refactor"]);
  fixLargeSha = await git(probeRepoDir, ["rev-parse", "HEAD"]);

  await git(probeRepoDir, ["checkout", "main"]);
  orphanSha = "f".repeat(40);

  selfRepoDir = join(config.reposRoot, "hasaki-orbit");
  mkdirSync(selfRepoDir, { recursive: true });
  await git(selfRepoDir, ["init", "-b", "main"]);
  writeFileSync(join(selfRepoDir, "README.md"), "# self\n");
  await git(selfRepoDir, ["add", "."]);
  await git(selfRepoDir, ["commit", "-m", "self"]);

  await q(
    pool,
    `INSERT INTO repositories(name, provider, path, enabled)
     VALUES ('probe-app', 'bitbucket', 'probe-app', true),
            ('hasaki-orbit', 'github', 'hasaki-orbit', true)`,
  );
});

after(async () => {
  if (probeRepoDir) rmSync(probeRepoDir, { recursive: true, force: true });
  if (selfRepoDir) rmSync(selfRepoDir, { recursive: true, force: true });
  await pool.end();
});

test("replayProbe accurately classifies discriminating, non_inferiority_only, and exclusions under a strict READ ONLY transaction", async () => {
  const verifiedOutcome = (withReview = true) => ({
    verified_level: withReview ? "review_passed" : "tests_passed",
    ladder: {
      coding_complete: { state: "proven", evidence: "ok" },
      tests_passed: { state: "proven", evidence: "ok" },
      review_passed: {
        state: withReview ? "proven" : "unknown",
        evidence: withReview ? "ok" : null,
      },
    },
  });

  // 1. DEEP discriminating candidate via regression_case_candidates + test file added
  const r1 = await createSeededRun({
    title: "SECRET_RUN_TITLE_ALPHA Fix billing double-refund bug",
    description: "Fix duplicate refund on installment orders when retry fires quickly.",
    profile: "DEEP",
    provider: "claude",
    outcome: verifiedOutcome(true),
    sourceRevisions: { "probe-app": { commit: baseSha } },
  });
  await addStep({
    runId: r1.runId,
    key: "implement",
    type: "coding_agent",
    position: 1,
    effectiveProvider: "claude",
  });
  await addStep({
    runId: r1.runId,
    key: "verify",
    type: "agent",
    position: 2,
    config: { independent: true },
  });
  await q(
    pool,
    `INSERT INTO regression_case_candidates(run_id, work_item_id, repository, base_commit, fix_commit, requirement, acceptance, safety)
     VALUES ($1, $2, 'probe-app', $3, $4, 'Fix duplicate refund on retry', '{}', '{}')`,
    [r1.runId, r1.workItemId, baseSha, fixWithTestSha],
  );

  // 2. FAST discriminating candidate via commit pair (no regression_case_candidates, no test changes)
  const r2 = await createSeededRun({
    title: "Refactor tax helper without regression entry",
    description: "Ensure tax calculation rounds consistently across currency pairs.",
    profile: "FAST",
    provider: "codex",
    outcome: verifiedOutcome(false),
    sourceRevisions: { "probe-app": { commit: baseSha } },
  });
  await addStep({
    runId: r2.runId,
    key: "implement",
    type: "coding_agent",
    position: 1,
    output: { commits: { "probe-app": fixNoTestSha } },
    effectiveProvider: "codex",
  });

  // 3. STANDARD non_inferiority_only (verified base commit, no fix_commit anywhere)
  const r3 = await createSeededRun({
    title: "Check order service invariants cleanly",
    description: "Verify idempotency guard across order validation handlers cleanly.",
    profile: "STANDARD",
    provider: "claude",
    outcome: verifiedOutcome(false),
    sourceRevisions: { "probe-app": { commit: baseSha } },
  });
  await addStep({ runId: r3.runId, key: "implement", type: "coding_agent", position: 1 });

  // 4. Excluded: human_clarification via workflow_questions
  const r4 = await createSeededRun({
    title: "Ambiguous tax requirement",
    description: "Clarify ambiguous tax threshold rules with operator before editing.",
    profile: "DEEP",
    provider: "claude",
    outcome: verifiedOutcome(true),
    sourceRevisions: { "probe-app": { commit: baseSha } },
  });
  const s4 = await addStep({
    runId: r4.runId,
    key: "implement",
    type: "coding_agent",
    position: 1,
  });
  await q(
    pool,
    `INSERT INTO workflow_questions(run_id, step_id, question, status, answer, answered_at)
     VALUES ($1, $2, 'Which region?', 'answered', 'VN', now())`,
    [r4.runId, s4.stepId],
  );

  // 5. Excluded: regression_reported in outcome_observations
  const r5 = await createSeededRun({
    title: "Broken deploy later rolled back",
    description: "Fix coupon validator edge case that caused rollback in production.",
    profile: "STANDARD",
    provider: "codex",
    outcome: verifiedOutcome(false),
    sourceRevisions: { "probe-app": { commit: baseSha } },
  });
  await addStep({ runId: r5.runId, key: "implement", type: "coding_agent", position: 1 });
  await q(
    pool,
    `INSERT INTO outcome_observations(kind, source_type, source_ref, run_id, verified, evidence, observed_at)
     VALUES ('regression_reported', 'manual', 'inc-1', $1, true, '{}', now())`,
    [r5.runId],
  );

  // 6. Excluded: external write tool call (NOT read_only)
  const r6 = await createSeededRun({
    title: "Called external write integration",
    description: "Update external ticket status during execution via MCP integration.",
    profile: "FAST",
    provider: "claude",
    outcome: verifiedOutcome(false),
    sourceRevisions: { "probe-app": { commit: baseSha } },
  });
  const s6 = await addStep({
    runId: r6.runId,
    key: "implement",
    type: "coding_agent",
    position: 1,
    createAttempt: true,
  });
  await q(
    pool,
    `INSERT INTO agent_context_tool_calls(attempt_id, run_id, step_id, owner_id, worker_instance, pack_id, tool, read_only, status, duration_ms, input_hash, evidence)
     VALUES ($1, $2, $3, $4, 'w-1', NULL, 'jira.transition', false, 'ok', 120, 'h1', '{}')`,
    [s6.attemptId, r6.runId, s6.stepId, ownerId],
  );

  // 7. Excluded: missing Git object (orphan SHA not in local git)
  const r7 = await createSeededRun({
    title: "GC deleted branch commit",
    description: "Fix handler whose commit SHA was garbage collected from checkout.",
    profile: "DEEP",
    provider: "claude",
    outcome: verifiedOutcome(true),
    sourceRevisions: { "probe-app": { commit: baseSha } },
  });
  await addStep({
    runId: r7.runId,
    key: "implement",
    type: "coding_agent",
    position: 1,
    output: { commits: { "probe-app": orphanSha } },
  });

  // 8. Excluded: diff > 25 files
  const r8 = await createSeededRun({
    title: "Large rename across 27 modules",
    description: "Rename shared helper across all 27 services and update imports.",
    profile: "DEEP",
    provider: "claude",
    outcome: verifiedOutcome(true),
    sourceRevisions: { "probe-app": { commit: baseSha } },
  });
  await addStep({
    runId: r8.runId,
    key: "implement",
    type: "coding_agent",
    position: 1,
    output: { commits: { "probe-app": fixLargeSha } },
  });

  // 9. Excluded: self-repository hasaki-orbit
  const r9 = await createSeededRun({
    title: "Self-modification run",
    description: "Modify own platform executor to support extra flag safely.",
    profile: "DEEP",
    provider: "claude",
    repos: ["hasaki-orbit"],
    outcome: verifiedOutcome(true),
    sourceRevisions: { "hasaki-orbit": { commit: baseSha } },
  });
  await addStep({ runId: r9.runId, key: "implement", type: "coding_agent", position: 1 });

  const beforeCount = (await one<{ c: number }>(
    pool,
    "SELECT count(*)::int AS c FROM workflow_runs",
  ))!.c;

  // Prove PostgreSQL enforces BEGIN TRANSACTION READ ONLY by attempting an INSERT inside the probe tx
  await assert.rejects(
    () =>
      runReplayProbe({
        since: new Date(Date.now() - 7 * 86_400_000),
        limit: 50,
        _onBeforeQueriesInReadOnlyTx: async (client) => {
          await client.query(
            "INSERT INTO work_items(code, source, title, description) VALUES ('WRITE-FAIL', 'manual', 'x', 'y')",
          );
        },
      }),
    (err: unknown) => (err as { code?: string }).code === "25006",
    "PostgreSQL must reject writes inside the probe READ ONLY transaction (25006)",
  );

  const report = await runReplayProbe({
    since: new Date(Date.now() - 7 * 86_400_000),
    limit: 50,
    listIds: true,
    includeRepoNames: false,
  });

  const afterCount = (await one<{ c: number }>(
    pool,
    "SELECT count(*)::int AS c FROM workflow_runs",
  ))!.c;
  assert.equal(afterCount, beforeCount);
  assert.equal(report.read_only_enforced, true);
  assert.equal(report.scanned_runs, 9);
  assert.equal(report.counts.discriminating_candidate, 2);
  assert.equal(report.counts.non_inferiority_only, 1);
  assert.equal(report.counts.excluded, 6);
  assert.deepEqual(
    report.ids?.discriminating_candidate,
    [r1.runId, r2.runId].sort((a, b) => a - b),
  );
  assert.deepEqual(report.ids?.non_inferiority_only, [r3.runId]);
  assert.equal(report.discriminating_breakdown.from_regression_case_candidates, 1);
  assert.equal(report.discriminating_breakdown.from_commit_pair_only, 1);
  assert.equal(report.exclusions_by_reason.human_clarification, 1);
  assert.equal(report.exclusions_by_reason.regression_or_rollback, 1);
  assert.equal(report.exclusions_by_reason.external_network_or_integration, 1);
  assert.equal(report.exclusions_by_reason.git_object_missing, 1);
  assert.equal(report.exclusions_by_reason.diff_too_large, 1);
  assert.equal(report.exclusions_by_reason.ineligible_or_self_repository, 1);

  // Privacy: default output omits repo names and never echoes titles/inputs
  assert.equal(report.repositories, undefined);
  const serialized = JSON.stringify(report);
  assert.doesNotMatch(serialized, /SECRET_RUN_TITLE_ALPHA/);
  assert.doesNotMatch(serialized, /SENSITIVE_INPUT_XYZ/);
  assert.doesNotMatch(serialized, /probe-app/);

  // CLI subprocess smoke check: must run read-only without secret leaks
  const { stdout } = await exec(
    process.execPath,
    [
      "--disable-warning=ExperimentalWarning",
      "src/cli/evalReplayProbe.ts",
      "--since",
      "7d",
      "--limit",
      "50",
      "--json",
      "--include-repo-names",
    ],
    { cwd: process.cwd(), env: process.env },
  );
  const cliJson = JSON.parse(stdout);
  assert.equal(cliJson.scanned_runs, 9);
  assert.equal(cliJson.counts.discriminating_candidate, 2);
  assert.ok(Array.isArray(cliJson.repositories));
  assert.match(stdout, /probe-app/);
  assert.doesNotMatch(stdout, /SECRET_RUN_TITLE_ALPHA/);

  // Human-readable text CLI mode without repo names: preserves privacy & shows uncheckable section
  const { stdout: textOut } = await exec(
    process.execPath,
    [
      "--disable-warning=ExperimentalWarning",
      "src/cli/evalReplayProbe.ts",
      "--since",
      "7d",
      "--limit",
      "50",
    ],
    { cwd: process.cwd(), env: process.env },
  );
  assert.match(textOut, /discriminating_candidate: 2/);
  assert.match(textOut, /Không kiểm tra được/i);
  assert.doesNotMatch(textOut, /probe-app/);
  assert.doesNotMatch(textOut, /SECRET_RUN_TITLE_ALPHA/);
  assert.doesNotMatch(textOut, /SENSITIVE_INPUT_XYZ/);
});

test("rejects non-sha40 base/fix commits without invoking git flag injection", async () => {
  // regression_case_candidates has a DB CHECK on sha shape; source_revisions / step output do not —
  // that is the path SHA40_RE must protect.
  const injectName = `replay-probe-inject-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  const injectPath = join(tmpdir(), injectName);
  const malicious = `--output=${injectPath}`;
  assert.equal(existsSync(injectPath), false);

  const verifiedOutcome = {
    verified_level: "tests_passed",
    ladder: {
      coding_complete: { state: "proven", evidence: "ok" },
      tests_passed: { state: "proven", evidence: "ok" },
      review_passed: { state: "unknown", evidence: null },
    },
  };
  const run = await createSeededRun({
    title: "Malicious commit strings must not reach git",
    description: "Ensure SHA validation rejects flag-shaped commits before any git I/O runs.",
    profile: "STANDARD",
    provider: "claude",
    outcome: verifiedOutcome,
    sourceRevisions: { "probe-app": { commit: malicious } },
  });
  await addStep({
    runId: run.runId,
    key: "implement",
    type: "coding_agent",
    position: 1,
    output: { commits: { "probe-app": `not-a-valid-sha/${injectName}` } },
    effectiveProvider: "claude",
  });

  const report = await runReplayProbe({
    since: new Date(Date.now() - 7 * 86_400_000),
    limit: 200,
    listIds: true,
  });
  assert.ok(report.ids?.excluded?.includes(run.runId));
  assert.ok((report.exclusions_by_reason.missing_base_commit ?? 0) >= 1);
  assert.equal(existsSync(injectPath), false, "git must never create the --output injection path");
});
