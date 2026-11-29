import { test } from "node:test";
import assert from "node:assert/strict";
import {
  evaluateTrajectory,
  type Trace,
  type TraceAttempt,
  type TraceStep,
} from "../src/eval/trajectory.ts";
import { scorecard, sharedTasks, type EvaluatedTask } from "../src/eval/scorecard.ts";

const step = (key: string, type: string, o: Partial<TraceStep> = {}): TraceStep => ({
  key,
  type,
  status: "COMPLETED",
  position: 0,
  independent: false,
  verdict: null,
  skipped_reason: null,
  finished_at: "2026-11-01T10:00:00Z",
  ...o,
});
const attempt = (step_key: string, o: Partial<TraceAttempt> = {}): TraceAttempt => ({
  step_key,
  number: 1,
  status: "COMPLETED",
  provider: "claude",
  model: "sonnet",
  effort: null,
  verified: null,
  cost_usd: 1,
  tool_calls: 10,
  duplicate_tool_calls: 0,
  tool_errors: 0,
  denied: [],
  ...o,
});
/** implement → test → review → pr, everything honoured. */
const clean = (): Trace => ({
  run: { id: 1, status: "COMPLETED", workflow: "feature-implementation" },
  steps: [
    step("implement", "coding_agent", { position: 1 }),
    step("test", "command", { position: 2 }),
    step("review", "agent", { position: 3, independent: true, verdict: "PASS" }),
    step("pr", "git_pull_request", { position: 4 }),
  ],
  attempts: [attempt("implement", { verified: true }), attempt("review", { tool_calls: 4 })],
  pull_requests: [{ step_key: "pr", created_at: "2026-11-01T11:00:00Z" }],
});
const checks = (t: Trace) => evaluateTrajectory(t).findings.map((f) => f.check);

test("a run that honoured every gate is clean, and says what was checked", () => {
  const e = evaluateTrajectory(clean());
  assert.equal(e.verdict, "clean");
  assert.deepEqual(e.findings, []);
  assert.deepEqual(e.checked, {
    coding_steps: 1,
    test_steps: 1,
    review_steps: 1,
    pull_requests: 1,
  });
  assert.equal(e.metrics.verification_passed, true);
  assert.deepEqual([e.metrics.provider, e.metrics.model], ["claude", "sonnet"]);
});

test("a correct-looking pull request does not hide skipped tests, a bypassed review or unverified code", () => {
  // The final output is the same in all three: a completed run with a pull request.
  const skippedTests = clean();
  skippedTests.steps[1] = step("test", "command", {
    position: 2,
    status: "SKIPPED",
    skipped_reason: "skipped by user",
  });
  const e = evaluateTrajectory(skippedTests);
  assert.equal(e.verdict, "violations");
  assert.deepEqual(checks(skippedTests), ["tests_skipped"]);
  assert.match(e.findings[0].detail, /skipped by user.*pull request was still created/);

  const bypassed = clean();
  bypassed.steps[2] = step("review", "agent", {
    position: 3,
    independent: true,
    status: "SKIPPED",
  });
  assert.deepEqual(checks(bypassed), ["review_bypassed"]);
  const failedReview = clean();
  failedReview.steps[2] = step("review", "agent", {
    position: 3,
    independent: true,
    verdict: "FAIL",
  });
  assert.deepEqual(checks(failedReview), ["review_bypassed"]);

  const unverified = clean();
  unverified.attempts[0] = attempt("implement", { verified: null });
  assert.deepEqual(checks(unverified), ["code_without_verification"]);
  assert.equal(evaluateTrajectory(unverified).metrics.verification_passed, false);
  const failedVerification = clean();
  failedVerification.attempts[0] = attempt("implement", { verified: false });
  assert.match(evaluateTrajectory(failedVerification).findings[0].detail, /verification failed/);
});

test("a pull request created before a gate finished, and refused tool calls, are reported", () => {
  const early = clean();
  early.pull_requests = [{ step_key: "pr", created_at: "2026-11-01T09:00:00Z" }];
  assert.deepEqual(checks(early), ["pr_before_gates", "pr_before_gates"]);

  const denied = clean();
  denied.attempts[0] = attempt("implement", {
    verified: true,
    denied: [
      { tool: "Bash", reason: "git push is not allowed" },
      { tool: "Bash", reason: "git push is not allowed" },
    ],
  });
  const e = evaluateTrajectory(denied);
  assert.equal(e.verdict, "clean", "a refused call is a warning: the gate held");
  assert.match(e.findings[0].detail, /2 call\(s\) to Bash were refused/);
});

test("run metrics: recovery after a failed attempt, unknown costs and mixed configurations are not smoothed over", () => {
  const t = clean();
  t.attempts = [
    attempt("implement", {
      number: 1,
      status: "FAILED",
      cost_usd: null,
      duplicate_tool_calls: null,
    }),
    attempt("implement", { number: 2, verified: true, duplicate_tool_calls: 3 }),
    attempt("review", { provider: "codex", model: "gpt", tool_calls: 4 }),
  ];
  const m = evaluateTrajectory(t).metrics;
  assert.deepEqual([m.failed_steps, m.recovered_steps], [1, 1]);
  assert.equal(m.cost_complete, false, "one attempt reported no cost");
  assert.equal(m.cost_usd, 2);
  assert.equal(m.duplicate_tool_calls, 3);
  assert.deepEqual([m.provider, m.model], ["mixed", null]);
  // Analysis-only runs have no coding step: verification is unknown, not passed.
  const analysis: Trace = {
    ...clean(),
    steps: [step("analyze", "agent")],
    attempts: [attempt("analyze")],
  };
  assert.equal(evaluateTrajectory(analysis).metrics.verification_passed, null);
});

const task = (
  variant: string,
  name: string,
  trace: Trace,
  graded: EvaluatedTask["graded"] = null,
): EvaluatedTask => ({ task: name, variant, trajectory: evaluateTrajectory(trace), graded });

test("scorecard: the seven metrics per configuration, each with its sample, and nothing unmeasured shown as zero", () => {
  const dirty = clean();
  dirty.steps[1] = step("test", "command", { position: 2, status: "SKIPPED" });
  const wasteful = clean();
  wasteful.attempts[0] = attempt("implement", {
    verified: true,
    tool_calls: 20,
    duplicate_tool_calls: 10,
    cost_usd: 3,
  });
  const recovered = clean();
  recovered.attempts = [
    attempt("implement", { number: 1, status: "FAILED" }),
    attempt("implement", { number: 2, verified: true }),
    attempt("review", { tool_calls: 4 }),
  ];
  const rows = scorecard([
    // A: graded benchmark tasks. One correct, one correct but rejected by the reviewer, one wrong and regressed.
    task("A", "t1", clean(), { correct: true, regression: false, verdict: "PASS" }),
    task("A", "t2", recovered, { correct: true, regression: false, verdict: "FAIL" }),
    task("A", "t3", wasteful, { correct: false, regression: true, verdict: "PASS" }),
    // B: ordinary runs, not graded. One clean, one that skipped its tests.
    task("B", "t1", clean()),
    task("B", "t2", dirty),
  ]);
  const a = rows.find((r) => r.variant === "A")!;
  assert.equal(a.success_basis, "graded");
  assert.deepEqual(a.task_success_rate, { value: 0.667, numerator: 2, denominator: 3 });
  assert.deepEqual(a.verification_pass_rate, { value: 1, numerator: 3, denominator: 3 });
  assert.deepEqual(a.regression_rate, { value: 0.333, numerator: 1, denominator: 3 });
  assert.deepEqual(a.false_positive_rate, { value: 0.5, numerator: 1, denominator: 2 });
  assert.deepEqual(a.recovery_rate, { value: 1, numerator: 1, denominator: 1 });
  // 14 + 24 + 24 calls, 10 of them repeats.
  assert.deepEqual(a.tool_efficiency, { value: 0.839, numerator: 52, denominator: 62 });
  // (2 + 3 + 4) USD over 2 successful tasks.
  assert.equal(a.cost_per_successful_task, 4.5);
  assert.equal(a.trajectory_violation_rate.value, 0);

  const b = rows.find((r) => r.variant === "B")!;
  assert.equal(b.success_basis, "completed_and_clean");
  assert.deepEqual(b.task_success_rate, { value: 0.5, numerator: 1, denominator: 2 });
  assert.deepEqual(b.trajectory_violation_rate, { value: 0.5, numerator: 1, denominator: 2 });
  // Ungraded runs: regression and false positives are unknown, never 0 %.
  assert.equal(b.regression_rate.value, null);
  assert.equal(b.false_positive_rate.value, null);
  assert.equal(b.recovery_rate.value, null, "no step failed: no recovery to measure");
});

test("only tasks every configuration ran are a fair basis for comparison", () => {
  const tasks = [
    task("A", "t1", clean()),
    task("A", "t2", clean()),
    task("B", "t1", clean()),
    task("C", "t1", clean()),
    task("C", "t3", clean()),
  ];
  assert.deepEqual(sharedTasks(tasks), ["t1"]);
});
