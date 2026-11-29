import { describe, test } from "node:test";
import assert from "node:assert/strict";
import {
  classifyReplayCandidate,
  EXCLUSION_REASONS,
  formatProbeText,
  mapWithConcurrencyLimit,
  PROBE_MAX_DIFF_FILES,
  PROBE_MAX_REPOS,
  PROBE_MIN_DESCRIPTION_CHARS,
  summarizeProbeReport,
  validSha40,
  type ReplayCandidateFacts,
} from "../src/eval/replayProbe.ts";
import { parseProbeArgs } from "../src/cli/evalReplayProbe.ts";

function baseFacts(overrides: Partial<ReplayCandidateFacts> = {}): ReplayCandidateFacts {
  return {
    run_id: 101,
    profile: "DEEP",
    role: "coding_agent",
    provider: "claude",
    run_status: "COMPLETED",
    is_evaluation_run: false,
    has_outcome: true,
    tests_passed_state: "proven",
    has_independent_verifier: true,
    review_passed_state: "proven",
    has_regression_or_rollback: false,
    has_questions: false,
    has_user_feedback: false,
    has_rejected_approval: false,
    has_scope_reapproval: false,
    has_step_network: false,
    has_external_integration_step: false,
    has_attempt_integration_calls: false,
    has_non_readonly_context_tool: false,
    has_allow_ci_edits: false,
    sanitized_description_length: 80,
    selected_repositories_count: 1,
    has_ineligible_or_self_repository: false,
    base_commit_present: true,
    base_commit_in_git: true,
    has_regression_candidate: true,
    fix_commit_present: true,
    fix_commit_in_git: true,
    fix_differs_from_base: true,
    diff_file_count: 3,
    touches_test_file: true,
    ...overrides,
  };
}

describe("validSha40 commit gate", () => {
  test("accepts lowercase 40-char hex and rejects flag-shaped or non-hex strings", () => {
    const ok = "a".repeat(40);
    assert.equal(validSha40(ok), ok);
    assert.equal(validSha40(`  ${ok.toUpperCase()}  `), ok);
    assert.equal(validSha40(`--output=/tmp/probe-inject-${Date.now()}`), null);
    assert.equal(validSha40("deadbeef"), null);
    assert.equal(validSha40("gggggggggggggggggggggggggggggggggggggggg"), null);
    assert.equal(validSha40("not a sha at all!"), null);
    assert.equal(validSha40(null), null);
    assert.equal(validSha40(12), null);
  });
});

describe("classifyReplayCandidate pure classifier", () => {
  test("classifies verified regression_case_candidate with <= 4 changed files and test changes as discriminating_candidate", () => {
    const res = classifyReplayCandidate(baseFacts());
    assert.equal(res.category, "discriminating_candidate");
    assert.deepEqual(res.reasons, []);
    assert.equal(res.candidate_source, "regression_case_candidate");
    assert.equal(res.diff_bucket, "1_to_4");
    assert.equal(res.touches_test_file, true);
    assert.deepEqual(res.cell, { profile: "DEEP", role: "coding_agent", provider: "claude" });
  });

  test("classifies verified commit_pair without regression_case_candidates and 5..25 diff files as discriminating_candidate", () => {
    const res = classifyReplayCandidate(
      baseFacts({
        has_regression_candidate: false,
        diff_file_count: 12,
        touches_test_file: false,
      }),
    );
    assert.equal(res.category, "discriminating_candidate");
    assert.equal(res.candidate_source, "commit_pair");
    assert.equal(res.diff_bucket, "5_to_25");
    assert.equal(res.touches_test_file, false);
  });

  test("treats exactly 25 diff files as eligible and > 25 diff files as excluded (diff_too_large)", () => {
    const ok = classifyReplayCandidate(baseFacts({ diff_file_count: PROBE_MAX_DIFF_FILES }));
    assert.equal(ok.category, "discriminating_candidate");
    assert.equal(ok.diff_bucket, "5_to_25");

    const tooBig = classifyReplayCandidate(
      baseFacts({ diff_file_count: PROBE_MAX_DIFF_FILES + 1 }),
    );
    assert.equal(tooBig.category, "excluded");
    assert.deepEqual(tooBig.reasons, ["diff_too_large"]);
    assert.equal(tooBig.diff_bucket, "over_25");
  });

  test("classifies verified run without independent verifier when review_passed is unknown as eligible", () => {
    const res = classifyReplayCandidate(
      baseFacts({
        profile: "FAST",
        has_independent_verifier: false,
        review_passed_state: "unknown",
        has_regression_candidate: false,
        fix_commit_present: false,
        fix_commit_in_git: false,
        fix_differs_from_base: false,
        diff_file_count: null,
        touches_test_file: null,
      }),
    );
    assert.equal(res.category, "non_inferiority_only");
    assert.deepEqual(res.reasons, []);
    assert.equal(res.candidate_source, null);
    assert.equal(res.diff_bucket, "unknown");
  });

  test("classifies zero-diff commit pair (base === fix) as non_inferiority_only, not discriminating", () => {
    const res = classifyReplayCandidate(
      baseFacts({
        has_regression_candidate: false,
        fix_differs_from_base: false,
        diff_file_count: 0,
        touches_test_file: false,
      }),
    );
    assert.equal(res.category, "non_inferiority_only");
    assert.equal(res.diff_bucket, "0");
    assert.equal(res.candidate_source, null);
  });

  test("truth table: every exclusion reason is detected cleanly and deterministically", () => {
    const cases: Array<
      [string, Partial<ReplayCandidateFacts>, (typeof EXCLUSION_REASONS)[number]]
    > = [
      ["evaluation_run", { is_evaluation_run: true }, "evaluation_run"],
      ["not_completed", { run_status: "FAILED" }, "not_completed"],
      ["missing_outcome", { has_outcome: false, tests_passed_state: null }, "missing_outcome"],
      ["tests_not_proven", { tests_passed_state: "not_reached" }, "tests_not_proven"],
      [
        "review_not_proven",
        { has_independent_verifier: true, review_passed_state: "unknown" },
        "review_not_proven",
      ],
      ["regression_or_rollback", { has_regression_or_rollback: true }, "regression_or_rollback"],
      ["human_clarification", { has_questions: true }, "human_clarification"],
      ["user_feedback", { has_user_feedback: true }, "user_intervention"],
      ["rejected_approval", { has_rejected_approval: true }, "user_intervention"],
      ["scope_reapproval", { has_scope_reapproval: true }, "user_intervention"],
      ["step_network", { has_step_network: true }, "external_network_or_integration"],
      [
        "external_integration_step",
        { has_external_integration_step: true },
        "external_network_or_integration",
      ],
      [
        "attempt_integration_calls",
        { has_attempt_integration_calls: true },
        "external_network_or_integration",
      ],
      [
        "non_readonly_context_tool",
        { has_non_readonly_context_tool: true },
        "external_network_or_integration",
      ],
      ["allow_ci_edits", { has_allow_ci_edits: true }, "allow_ci_edits"],
      [
        "short_description",
        { sanitized_description_length: PROBE_MIN_DESCRIPTION_CHARS - 1 },
        "insufficient_sanitized_description",
      ],
      ["no_selected_repositories", { selected_repositories_count: 0 }, "no_selected_repositories"],
      [
        "too_many_repositories",
        { selected_repositories_count: PROBE_MAX_REPOS + 1 },
        "too_many_repositories",
      ],
      [
        "ineligible_or_self_repository",
        { has_ineligible_or_self_repository: true },
        "ineligible_or_self_repository",
      ],
      ["missing_base_commit", { base_commit_present: false }, "missing_base_commit"],
      ["base_missing_in_git", { base_commit_in_git: false }, "git_object_missing"],
      ["fix_missing_in_git", { fix_commit_in_git: false }, "git_object_missing"],
      ["diff_too_large", { diff_file_count: PROBE_MAX_DIFF_FILES + 5 }, "diff_too_large"],
    ];

    for (const [label, patch, expected] of cases) {
      const result = classifyReplayCandidate(baseFacts(patch));
      assert.equal(result.category, "excluded", `${label} must be excluded`);
      assert.ok(
        result.reasons.includes(expected),
        `${label} expected ${expected}, got ${result.reasons}`,
      );
    }
  });
});

describe("summarizeProbeReport & privacy formatting", () => {
  test("aggregates cells, gate readiness, uncheckable items, and honors privacy flags", () => {
    const facts: ReplayCandidateFacts[] = [
      // 7 DEEP coding_agent discriminating candidates (>= 6 suite min, < 30 cell gate)
      ...Array.from({ length: 7 }, (_, i) =>
        baseFacts({
          run_id: 200 + i,
          profile: "DEEP",
          role: "coding_agent",
          provider: i % 2 === 0 ? "claude" : "codex",
          has_regression_candidate: i < 4,
          diff_file_count: i < 5 ? 3 : 8,
          touches_test_file: i < 6,
          selected_repositories: ["repo-alpha"],
        }),
      ),
      // 2 FAST non-inferiority-only
      baseFacts({
        run_id: 300,
        profile: "FAST",
        role: "coding_agent",
        provider: "codex",
        has_independent_verifier: false,
        review_passed_state: "unknown",
        has_regression_candidate: false,
        fix_commit_present: false,
        fix_commit_in_git: false,
        fix_differs_from_base: false,
        diff_file_count: null,
        touches_test_file: null,
        selected_repositories: ["repo-beta"],
      }),
      // 1 excluded (diff > 25 + question)
      baseFacts({
        run_id: 301,
        profile: "STANDARD",
        role: "coding_agent",
        provider: "claude",
        has_questions: true,
        diff_file_count: 30,
        selected_repositories: ["repo-secret-name"],
      }),
    ];

    const since = new Date("2026-08-01T00:00:00.000Z");
    const defaultReport = summarizeProbeReport({
      facts,
      since,
      limit: 500,
      listIds: false,
      includeRepoNames: false,
    });

    assert.equal(defaultReport.scanned_runs, 9);
    assert.equal(defaultReport.verified_runs, 9);
    assert.equal(defaultReport.counts.discriminating_candidate, 7);
    assert.equal(defaultReport.counts.non_inferiority_only, 1);
    assert.equal(defaultReport.counts.excluded, 1);
    assert.equal(defaultReport.discriminating_breakdown.from_regression_case_candidates, 4);
    assert.equal(defaultReport.discriminating_breakdown.from_commit_pair_only, 3);
    assert.equal(defaultReport.discriminating_breakdown.touches_test_file, 6);
    assert.equal(defaultReport.discriminating_breakdown.diff_files.lte_4, 5);
    assert.equal(defaultReport.discriminating_breakdown.diff_files.from_5_to_25, 2);
    assert.equal(defaultReport.discriminating_breakdown.diff_files.over_25_excluded, 1);
    assert.equal(defaultReport.exclusions_by_reason.human_clarification, 1);
    assert.equal(defaultReport.exclusions_by_reason.diff_too_large, 1);

    // Privacy by default: no IDs and no repo names
    assert.equal(defaultReport.ids, undefined);
    assert.equal(defaultReport.repositories, undefined);
    const defaultText = formatProbeText(defaultReport);
    assert.doesNotMatch(defaultText, /repo-alpha|repo-secret-name/);
    assert.doesNotMatch(defaultText, /\b200\b|\b301\b/);
    assert.match(defaultText, /không kiểm tra được/i);
    assert.ok(defaultReport.uncheckable.length >= 4);

    // Actionable conclusion: ready for pilot batch (>= 6), caveat (< 30 in DEEP x coding_agent), needs A-PR3
    assert.equal(defaultReport.conclusion.status, "READY_FOR_PILOT_WITH_CAVEAT");
    assert.equal(defaultReport.conclusion.can_start_apr1_apr2, true);
    assert.equal(defaultReport.conclusion.needs_apr3_hidden_test_patch, true);
    assert.equal(defaultReport.conclusion.deep_coding_agent_discriminating, 7);
    assert.equal(defaultReport.conclusion.deep_coding_agent_meets_gate_30, false);

    // Opt-in --list-ids and --include-repo-names
    const detailedReport = summarizeProbeReport({
      facts,
      since,
      limit: 500,
      listIds: true,
      includeRepoNames: true,
    });
    assert.deepEqual(
      detailedReport.ids?.discriminating_candidate,
      [200, 201, 202, 203, 204, 205, 206],
    );
    assert.deepEqual(detailedReport.ids?.non_inferiority_only, [300]);
    assert.deepEqual(detailedReport.ids?.excluded, [301]);
    assert.equal(detailedReport.repositories?.length, 3);
    const detailedText = formatProbeText(detailedReport);
    assert.match(detailedText, /repo-alpha/);
    assert.match(detailedText, /200, 201/);
  });

  test("marks INSUFFICIENT_DATA when discriminating candidates < 6 even if non_inferiority_only >= 6", () => {
    const facts = Array.from({ length: 8 }, (_, i) =>
      baseFacts({
        run_id: 400 + i,
        has_regression_candidate: false,
        fix_commit_present: false,
        fix_commit_in_git: false,
        fix_differs_from_base: false,
        diff_file_count: null,
        touches_test_file: null,
      }),
    );
    const report = summarizeProbeReport({
      facts,
      since: new Date("2026-08-01T00:00:00.000Z"),
      limit: 500,
      listIds: false,
      includeRepoNames: false,
    });
    assert.equal(report.counts.non_inferiority_only, 8);
    assert.equal(report.conclusion.status, "INSUFFICIENT_DATA");
    assert.equal(report.conclusion.can_start_apr1_apr2, false);
  });
});

describe("bounded git concurrency & CLI argument parser", () => {
  test("mapWithConcurrencyLimit never exceeds the configured worker limit", async () => {
    let active = 0;
    let peak = 0;
    const inputs = Array.from({ length: 20 }, (_, i) => i);
    const out = await mapWithConcurrencyLimit(inputs, 4, async (n) => {
      active++;
      peak = Math.max(peak, active);
      await new Promise((r) => setTimeout(r, 5));
      active--;
      return n * 2;
    });
    assert.ok(peak <= 4, `peak concurrency ${peak} must be <= 4`);
    assert.equal(peak, 4);
    assert.deepEqual(
      out,
      inputs.map((n) => n * 2),
    );
  });

  test("parseProbeArgs parses defaults, relative/ISO --since, --limit, and rejects invalid flags", () => {
    const now = new Date("2026-11-29T00:00:00.000Z");
    const def = parseProbeArgs([], now);
    assert.equal(def.limit, 500);
    assert.equal(def.json, false);
    assert.equal(def.listIds, false);
    assert.equal(def.includeRepoNames, false);
    assert.equal(def.help, false);
    assert.equal(def.since.toISOString(), "2026-08-31T00:00:00.000Z");

    const custom = parseProbeArgs(
      ["--since", "2026-10-01", "--limit", "120", "--json", "--list-ids", "--include-repo-names"],
      now,
    );
    assert.equal(custom.since.toISOString(), "2026-10-01T00:00:00.000Z");
    assert.equal(custom.limit, 120);
    assert.equal(custom.json, true);
    assert.equal(custom.listIds, true);
    assert.equal(custom.includeRepoNames, true);

    const rel = parseProbeArgs(["--since", "30d"], now);
    assert.equal(rel.since.toISOString(), "2026-10-30T00:00:00.000Z");

    assert.throws(() => parseProbeArgs(["--since", "not-a-date"], now), /invalid --since/);
    assert.throws(() => parseProbeArgs(["--limit", "0"], now), /invalid --limit/);
    assert.throws(() => parseProbeArgs(["--limit", "abc"], now), /invalid --limit/);
    assert.throws(() => parseProbeArgs(["--unknown"], now));
    assert.throws(() => parseProbeArgs(["positional"], now));
  });
});
