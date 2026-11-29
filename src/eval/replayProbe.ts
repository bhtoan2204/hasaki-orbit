import { existsSync } from "node:fs";
import { execFile } from "node:child_process";
import { join } from "node:path";
import { promisify } from "node:util";
import type { Pool, PoolClient } from "pg";
import { config } from "../config.ts";
import { pool } from "../db/pool.ts";
import { TEST_FILE } from "../agent/scopeGuard.ts";
import { redactContextText } from "../context/redact.ts";
import { sanitizeRequirement } from "../learning/patterns.ts";
import {
  directoryIsSelfRepository,
  isSelfRepository,
  overlapsLiveApplication,
} from "../platform/selfDevelopment.ts";
import { resolveRepoPath, type LocalRepository } from "../repos/paths.ts";

const exec = promisify(execFile);

export const DEFAULT_PROBE_WINDOW_DAYS = 90;
export const DEFAULT_PROBE_LIMIT = 500;
export const PROBE_MAX_REPOS = 4;
export const PROBE_MAX_DIFF_FILES = 25;
export const PROBE_SMALL_DIFF_FILES = 4;
export const PROBE_MIN_DESCRIPTION_CHARS = 20;
export const PROBE_MIN_SUITE_CASES = 6;
export const PROBE_MAX_SUITE_CASES = 20;
export const PROBE_GATE_CELL_MIN_SAMPLES = 30;
export const PROBE_GIT_CONCURRENCY = 4;
export const PROBE_GIT_TIMEOUT_MS = 5_000;
export const PROBE_STATEMENT_TIMEOUT_MS = 15_000;

const SHA40_RE = /^[0-9a-f]{40}$/;
const SELF_REPO_NAME_RE =
  /^(?:hasaki-agentic-engineering-platform|claude-task-platform|hasaki-orbit|hasaki-orbit-core)$/i;

/** Builtin workflow integration actions that run locally without calling external systems. */
const INTERNAL_INTEGRATION_ACTIONS = new Set([
  "repository_discovery",
  "select_repositories",
  "cleanup_workspaces",
  "integrate_subtasks",
  "subtask_integration",
  "merge_into_branch",
  "publish_report",
  "proof_of_fix",
  "evidence_report",
  "impact_analysis",
  "noop",
]);

export type ReplayRole = "coding_agent" | "agent" | "verifier" | "unknown";
export type ClassificationCategory =
  "discriminating_candidate" | "non_inferiority_only" | "excluded";
export type DiffBucket = "0" | "1_to_4" | "5_to_25" | "over_25" | "unknown";

export const EXCLUSION_REASONS = [
  "evaluation_run",
  "not_completed",
  "missing_outcome",
  "tests_not_proven",
  "review_not_proven",
  "regression_or_rollback",
  "human_clarification",
  "user_intervention",
  "external_network_or_integration",
  "allow_ci_edits",
  "insufficient_sanitized_description",
  "no_selected_repositories",
  "too_many_repositories",
  "ineligible_or_self_repository",
  "missing_base_commit",
  "git_object_missing",
  "diff_too_large",
] as const;
export type ExclusionReason = (typeof EXCLUSION_REASONS)[number];

export const UNCHECKABLE_CONDITIONS: readonly string[] = [
  "Lệnh shell trong step command/coding_agent có gọi mạng ngoài hoặc dịch vụ không khai báo (khi step.config.network không bật)",
  "agent_context_tool_calls với read_only=true đọc dữ liệu động từ hệ thống ngoài (Splunk/SigNoz/ArgoCD/QC DB) mà sandbox không tái tạo được",
  "Khả năng chạy offline và tính chất fail-at-base / pass-at-fix thực tế của validation.commands (A0 không chạy lệnh test trên host; cần calibrate trong eval sandbox ở A-PR2/A-PR3)",
  "Quyền truy cập theo user trên remote (effectivePermissions / Bitbucket ACLs) trong phạm vi CLI offline không có actor",
  "Khôi phục base_commit qua git merge-base origin/<default_branch> với run trước migration 095 (A0 không fetch/đọc remote)",
  "Nội dung bí mật/nghiệp vụ nhạy cảm đòi hỏi đánh giá ngữ nghĩa ngoài các mẫu regex redact (sanitizeRequirement / redactContextText)",
];

export interface ReplayCandidateFacts {
  run_id: number;
  profile: string;
  role: ReplayRole;
  provider: string;
  run_status: string;
  is_evaluation_run: boolean;
  has_outcome: boolean;
  tests_passed_state: "proven" | "not_reached" | "unknown" | null;
  has_independent_verifier: boolean;
  review_passed_state: "proven" | "not_reached" | "unknown" | null;
  has_regression_or_rollback: boolean;
  has_questions: boolean;
  has_user_feedback: boolean;
  has_rejected_approval: boolean;
  has_scope_reapproval: boolean;
  has_step_network: boolean;
  has_external_integration_step: boolean;
  has_attempt_integration_calls: boolean;
  has_non_readonly_context_tool: boolean;
  has_allow_ci_edits: boolean;
  sanitized_description_length: number;
  selected_repositories_count: number;
  has_ineligible_or_self_repository: boolean;
  base_commit_present: boolean;
  base_commit_in_git: boolean;
  has_regression_candidate: boolean;
  fix_commit_present: boolean;
  fix_commit_in_git: boolean;
  fix_differs_from_base: boolean;
  diff_file_count: number | null;
  touches_test_file: boolean | null;
  selected_repositories?: string[];
}

export interface ReplayClassification {
  run_id: number;
  category: ClassificationCategory;
  reasons: ExclusionReason[];
  cell: {
    profile: string;
    role: ReplayRole;
    provider: string;
  };
  diff_bucket: DiffBucket;
  diff_file_count: number | null;
  touches_test_file: boolean | null;
  candidate_source: "regression_case_candidate" | "commit_pair" | null;
  has_regression_candidate: boolean;
}

export interface CellCounts {
  profile: string;
  role: ReplayRole;
  provider: string;
  total: number;
  discriminating: number;
  non_inferiority_only: number;
  excluded: number;
  regression_candidates: number;
  touches_test_file: number;
  meets_min_suite_6: boolean;
  meets_gate_30: boolean;
}

export interface ProbeActionConclusion {
  status: "READY_FOR_FULL_EVAL" | "READY_FOR_PILOT_WITH_CAVEAT" | "INSUFFICIENT_DATA";
  can_start_apr1_apr2: boolean;
  needs_apr3_hidden_test_patch: boolean;
  deep_coding_agent_discriminating: number;
  deep_coding_agent_meets_gate_30: boolean;
  message: string;
}

export interface ProbeReport {
  since: string;
  limit: number;
  read_only_enforced: true;
  scanned_runs: number;
  verified_runs: number;
  counts: {
    discriminating_candidate: number;
    non_inferiority_only: number;
    excluded: number;
  };
  discriminating_breakdown: {
    from_regression_case_candidates: number;
    from_commit_pair_only: number;
    touches_test_file: number;
    no_test_file_change: number;
    unknown_test_files: number;
    diff_files: {
      lte_4: number;
      from_5_to_25: number;
      over_25_excluded: number;
    };
  };
  exclusions_by_reason: Record<ExclusionReason, number>;
  cells: CellCounts[];
  by_profile_role: Array<Omit<CellCounts, "provider">>;
  conclusion: ProbeActionConclusion;
  uncheckable: string[];
  ids?: {
    discriminating_candidate: number[];
    non_inferiority_only: number[];
    excluded: number[];
  };
  repositories?: Array<{
    name: string;
    total: number;
    discriminating: number;
    non_inferiority_only: number;
    excluded: number;
  }>;
}

function diffBucketOf(count: number | null): DiffBucket {
  if (count === null || !Number.isFinite(count) || count < 0) return "unknown";
  if (count === 0) return "0";
  if (count <= PROBE_SMALL_DIFF_FILES) return "1_to_4";
  if (count <= PROBE_MAX_DIFF_FILES) return "5_to_25";
  return "over_25";
}

export function isVerifiedRunFacts(f: ReplayCandidateFacts): boolean {
  return (
    !f.is_evaluation_run &&
    f.run_status === "COMPLETED" &&
    f.has_outcome &&
    f.tests_passed_state === "proven" &&
    (!f.has_independent_verifier || f.review_passed_state === "proven") &&
    !f.has_regression_or_rollback
  );
}

/**
 * Pure, deterministic eligibility & cohort classifier intended for direct reuse by A-PR2 (`replaySuite.ts`).
 */
export function classifyReplayCandidate(facts: ReplayCandidateFacts): ReplayClassification {
  const reasons = new Set<ExclusionReason>();

  if (facts.is_evaluation_run) reasons.add("evaluation_run");
  if (facts.run_status !== "COMPLETED") reasons.add("not_completed");
  if (!facts.has_outcome) reasons.add("missing_outcome");
  if (facts.has_outcome && facts.tests_passed_state !== "proven") reasons.add("tests_not_proven");
  if (facts.has_independent_verifier && facts.review_passed_state !== "proven") {
    reasons.add("review_not_proven");
  }
  if (facts.has_regression_or_rollback) reasons.add("regression_or_rollback");

  if (facts.has_questions) reasons.add("human_clarification");
  if (facts.has_user_feedback || facts.has_rejected_approval || facts.has_scope_reapproval) {
    reasons.add("user_intervention");
  }

  if (
    facts.has_step_network ||
    facts.has_external_integration_step ||
    facts.has_attempt_integration_calls ||
    facts.has_non_readonly_context_tool
  ) {
    reasons.add("external_network_or_integration");
  }
  if (facts.has_allow_ci_edits) reasons.add("allow_ci_edits");

  if (facts.sanitized_description_length < PROBE_MIN_DESCRIPTION_CHARS) {
    reasons.add("insufficient_sanitized_description");
  }
  if (facts.selected_repositories_count === 0) reasons.add("no_selected_repositories");
  if (facts.selected_repositories_count > PROBE_MAX_REPOS) reasons.add("too_many_repositories");
  if (facts.has_ineligible_or_self_repository) reasons.add("ineligible_or_self_repository");

  if (!facts.base_commit_present) {
    reasons.add("missing_base_commit");
  } else if (
    !facts.has_ineligible_or_self_repository &&
    facts.selected_repositories_count > 0 &&
    (!facts.base_commit_in_git || (facts.fix_commit_present && !facts.fix_commit_in_git))
  ) {
    reasons.add("git_object_missing");
  }

  if (facts.diff_file_count !== null && facts.diff_file_count > PROBE_MAX_DIFF_FILES) {
    reasons.add("diff_too_large");
  }

  const orderedReasons = EXCLUSION_REASONS.filter((r) => reasons.has(r));
  const diff_bucket = diffBucketOf(facts.diff_file_count);
  const cell = {
    profile: facts.profile || "STANDARD",
    role: facts.role,
    provider: facts.provider || "unknown",
  };

  if (orderedReasons.length > 0) {
    return {
      run_id: facts.run_id,
      category: "excluded",
      reasons: orderedReasons,
      cell,
      diff_bucket,
      diff_file_count: facts.diff_file_count,
      touches_test_file: facts.touches_test_file,
      candidate_source: null,
      has_regression_candidate: facts.has_regression_candidate,
    };
  }

  const hasValidDiff =
    facts.fix_commit_present &&
    facts.fix_commit_in_git &&
    facts.fix_differs_from_base &&
    facts.diff_file_count !== null &&
    facts.diff_file_count > 0 &&
    facts.diff_file_count <= PROBE_MAX_DIFF_FILES;

  if (hasValidDiff) {
    return {
      run_id: facts.run_id,
      category: "discriminating_candidate",
      reasons: [],
      cell,
      diff_bucket,
      diff_file_count: facts.diff_file_count,
      touches_test_file: facts.touches_test_file,
      candidate_source: facts.has_regression_candidate
        ? "regression_case_candidate"
        : "commit_pair",
      has_regression_candidate: facts.has_regression_candidate,
    };
  }

  return {
    run_id: facts.run_id,
    category: "non_inferiority_only",
    reasons: [],
    cell,
    diff_bucket,
    diff_file_count: facts.diff_file_count,
    touches_test_file: facts.touches_test_file,
    candidate_source: null,
    has_regression_candidate: facts.has_regression_candidate,
  };
}

/** Runs an async mapper with bounded concurrency to prevent spawning unconstrained child processes. */
export async function mapWithConcurrencyLimit<T, R>(
  items: readonly T[],
  limit: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) return [];
  const cap = Math.max(1, Math.min(limit, items.length));
  const out = new Array<R>(items.length);
  let nextIndex = 0;

  async function loop() {
    for (;;) {
      const idx = nextIndex++;
      if (idx >= items.length) return;
      out[idx] = await worker(items[idx], idx);
    }
  }

  await Promise.all(Array.from({ length: cap }, () => loop()));
  return out;
}

const PROFILE_ORDER = ["MICRO", "FAST", "STANDARD", "DEEP"];
const ROLE_ORDER: ReplayRole[] = ["coding_agent", "agent", "verifier", "unknown"];

function rankKey(value: string, order: readonly string[]): number {
  const idx = order.indexOf(value);
  return idx === -1 ? order.length : idx;
}

function emptyExclusionsRecord(): Record<ExclusionReason, number> {
  return Object.fromEntries(EXCLUSION_REASONS.map((r) => [r, 0])) as Record<
    ExclusionReason,
    number
  >;
}

function buildActionConclusion(opts: {
  discriminating: number;
  nonInferiority: number;
  deepCodingAgent: number;
  fromRegCandidates: number;
  touchesTests: number;
}): ProbeActionConclusion {
  const needsApr3 = opts.fromRegCandidates > 0 || opts.touchesTests > 0;
  const meetsGate30 = opts.deepCodingAgent >= PROBE_GATE_CELL_MIN_SAMPLES;

  if (opts.discriminating < PROBE_MIN_SUITE_CASES) {
    return {
      status: "INSUFFICIENT_DATA",
      can_start_apr1_apr2: false,
      needs_apr3_hidden_test_patch: needsApr3,
      deep_coding_agent_discriminating: opts.deepCodingAgent,
      deep_coding_agent_meets_gate_30: false,
      message:
        `CHƯA ĐỦ DỮ LIỆU cho A-PR1/A-PR2: mới có ${opts.discriminating} case discriminating_candidate ` +
        `(tối thiểu cần ${PROBE_MIN_SUITE_CASES} cho 1 suite theo SuiteSchema; ` +
        `${opts.nonInferiority} case non_inferiority_only không được tính vào cổng verified rate). ` +
        `Cần kiểm tra lý do loại (thiếu base_commit/mất git object/external tool) trước khi triển khai tiếp.`,
    };
  }

  if (meetsGate30) {
    return {
      status: "READY_FOR_FULL_EVAL",
      can_start_apr1_apr2: true,
      needs_apr3_hidden_test_patch: needsApr3,
      deep_coding_agent_discriminating: opts.deepCodingAgent,
      deep_coding_agent_meets_gate_30: true,
      message:
        `ĐỦ DỮ LIỆU sang A-PR1/A-PR2: có ${opts.discriminating} discriminating_candidate và ô trọng tâm ` +
        `DEEP×coding_agent đạt ${opts.deepCodingAgent} (>= ${PROBE_GATE_CELL_MIN_SAMPLES} theo cổng Mục 7). ` +
        (needsApr3
          ? `CẦN làm A-PR3 (hidden_test_patch) vì có ${opts.fromRegCandidates} regression_case_candidates và ${opts.touchesTests} case có sửa TEST_FILE.`
          : `Chưa cần ngay A-PR3 nếu các case đã tự fail ở base_commit (kiểm chứng khi calibrate trong sandbox).`),
    };
  }

  return {
    status: "READY_FOR_PILOT_WITH_CAVEAT",
    can_start_apr1_apr2: true,
    needs_apr3_hidden_test_patch: needsApr3,
    deep_coding_agent_discriminating: opts.deepCodingAgent,
    deep_coding_agent_meets_gate_30: false,
    message:
      `ĐỦ ĐỂ DỰNG SUITE PILOT (A-PR1/A-PR2): có ${opts.discriminating} discriminating_candidate ` +
      `(>= ${PROBE_MIN_SUITE_CASES}), nhưng ô trọng tâm DEEP×coding_agent hiện mới có ${opts.deepCodingAgent} ` +
      `(< ${PROBE_GATE_CELL_MIN_SAMPLES} theo cổng Mục 7 — sẽ cần chạy nhiều batch hoặc ghép shadow production để chốt bật cờ). ` +
      (needsApr3
        ? `CẦN làm A-PR3 (hidden_test_patch) vì có ${opts.fromRegCandidates} regression_case_candidates và ${opts.touchesTests} case chạm TEST_FILE.`
        : `Kiểm tra thêm trong sandbox ở A-PR2 xem validation.commands có fail sẵn tại base_commit không trước khi quyết định A-PR3.`),
  };
}

export function summarizeProbeReport(input: {
  facts: readonly ReplayCandidateFacts[];
  since: Date;
  limit: number;
  listIds: boolean;
  includeRepoNames: boolean;
}): ProbeReport {
  const exclusions = emptyExclusionsRecord();
  const cellMap = new Map<string, CellCounts>();
  const profileRoleMap = new Map<string, Omit<CellCounts, "provider">>();
  const repoMap = new Map<
    string,
    {
      name: string;
      total: number;
      discriminating: number;
      non_inferiority_only: number;
      excluded: number;
    }
  >();

  let verifiedRuns = 0;
  let discriminatingCount = 0;
  let nonInferiorityCount = 0;
  let excludedCount = 0;
  let fromReg = 0;
  let fromPair = 0;
  let touchesTest = 0;
  let noTestChange = 0;
  let unknownTest = 0;
  let diffLte4 = 0;
  let diff5To25 = 0;
  let diffOver25Excluded = 0;

  const ids = input.listIds
    ? {
        discriminating_candidate: [] as number[],
        non_inferiority_only: [] as number[],
        excluded: [] as number[],
      }
    : undefined;

  for (const facts of input.facts) {
    if (isVerifiedRunFacts(facts)) verifiedRuns++;
    const c = classifyReplayCandidate(facts);

    for (const reason of c.reasons) {
      exclusions[reason]++;
    }
    if (c.diff_bucket === "over_25") {
      diffOver25Excluded++;
    }

    const cellKey = `${c.cell.profile}\0${c.cell.role}\0${c.cell.provider}`;
    let cell = cellMap.get(cellKey);
    if (!cell) {
      cell = {
        profile: c.cell.profile,
        role: c.cell.role,
        provider: c.cell.provider,
        total: 0,
        discriminating: 0,
        non_inferiority_only: 0,
        excluded: 0,
        regression_candidates: 0,
        touches_test_file: 0,
        meets_min_suite_6: false,
        meets_gate_30: false,
      };
      cellMap.set(cellKey, cell);
    }

    const prKey = `${c.cell.profile}\0${c.cell.role}`;
    let pr = profileRoleMap.get(prKey);
    if (!pr) {
      pr = {
        profile: c.cell.profile,
        role: c.cell.role,
        total: 0,
        discriminating: 0,
        non_inferiority_only: 0,
        excluded: 0,
        regression_candidates: 0,
        touches_test_file: 0,
        meets_min_suite_6: false,
        meets_gate_30: false,
      };
      profileRoleMap.set(prKey, pr);
    }

    cell.total++;
    pr.total++;

    if (c.category === "discriminating_candidate") {
      discriminatingCount++;
      cell.discriminating++;
      pr.discriminating++;
      if (c.candidate_source === "regression_case_candidate") {
        fromReg++;
        cell.regression_candidates++;
        pr.regression_candidates++;
      } else {
        fromPair++;
      }
      if (c.touches_test_file === true) {
        touchesTest++;
        cell.touches_test_file++;
        pr.touches_test_file++;
      } else if (c.touches_test_file === false) {
        noTestChange++;
      } else {
        unknownTest++;
      }
      if (c.diff_bucket === "1_to_4") diffLte4++;
      else if (c.diff_bucket === "5_to_25") diff5To25++;
      ids?.discriminating_candidate.push(c.run_id);
    } else if (c.category === "non_inferiority_only") {
      nonInferiorityCount++;
      cell.non_inferiority_only++;
      pr.non_inferiority_only++;
      ids?.non_inferiority_only.push(c.run_id);
    } else {
      excludedCount++;
      cell.excluded++;
      pr.excluded++;
      ids?.excluded.push(c.run_id);
    }

    if (input.includeRepoNames && facts.selected_repositories) {
      for (const repoName of facts.selected_repositories) {
        let entry = repoMap.get(repoName);
        if (!entry) {
          entry = {
            name: repoName,
            total: 0,
            discriminating: 0,
            non_inferiority_only: 0,
            excluded: 0,
          };
          repoMap.set(repoName, entry);
        }
        entry.total++;
        if (c.category === "discriminating_candidate") entry.discriminating++;
        else if (c.category === "non_inferiority_only") entry.non_inferiority_only++;
        else entry.excluded++;
      }
    }
  }

  for (const row of cellMap.values()) {
    row.meets_min_suite_6 = row.discriminating >= PROBE_MIN_SUITE_CASES;
    row.meets_gate_30 = row.discriminating >= PROBE_GATE_CELL_MIN_SAMPLES;
  }
  for (const row of profileRoleMap.values()) {
    row.meets_min_suite_6 = row.discriminating >= PROBE_MIN_SUITE_CASES;
    row.meets_gate_30 = row.discriminating >= PROBE_GATE_CELL_MIN_SAMPLES;
  }

  const cells = [...cellMap.values()].sort(
    (a, b) =>
      rankKey(a.profile, PROFILE_ORDER) - rankKey(b.profile, PROFILE_ORDER) ||
      rankKey(a.role, ROLE_ORDER) - rankKey(b.role, ROLE_ORDER) ||
      a.provider.localeCompare(b.provider),
  );
  const byProfileRole = [...profileRoleMap.values()].sort(
    (a, b) =>
      rankKey(a.profile, PROFILE_ORDER) - rankKey(b.profile, PROFILE_ORDER) ||
      rankKey(a.role, ROLE_ORDER) - rankKey(b.role, ROLE_ORDER),
  );

  if (ids) {
    ids.discriminating_candidate.sort((a, b) => a - b);
    ids.non_inferiority_only.sort((a, b) => a - b);
    ids.excluded.sort((a, b) => a - b);
  }

  const deepCoding =
    byProfileRole.find((r) => r.profile === "DEEP" && r.role === "coding_agent")?.discriminating ??
    0;

  return {
    since: input.since.toISOString(),
    limit: input.limit,
    read_only_enforced: true,
    scanned_runs: input.facts.length,
    verified_runs: verifiedRuns,
    counts: {
      discriminating_candidate: discriminatingCount,
      non_inferiority_only: nonInferiorityCount,
      excluded: excludedCount,
    },
    discriminating_breakdown: {
      from_regression_case_candidates: fromReg,
      from_commit_pair_only: fromPair,
      touches_test_file: touchesTest,
      no_test_file_change: noTestChange,
      unknown_test_files: unknownTest,
      diff_files: {
        lte_4: diffLte4,
        from_5_to_25: diff5To25,
        over_25_excluded: diffOver25Excluded,
      },
    },
    exclusions_by_reason: exclusions,
    cells,
    by_profile_role: byProfileRole,
    conclusion: buildActionConclusion({
      discriminating: discriminatingCount,
      nonInferiority: nonInferiorityCount,
      deepCodingAgent: deepCoding,
      fromRegCandidates: fromReg,
      touchesTests: touchesTest,
    }),
    uncheckable: [...UNCHECKABLE_CONDITIONS],
    ...(ids ? { ids } : {}),
    ...(input.includeRepoNames
      ? {
          repositories: [...repoMap.values()].sort(
            (a, b) => b.total - a.total || a.name.localeCompare(b.name),
          ),
        }
      : {}),
  };
}

export function formatProbeText(report: ProbeReport): string {
  const lines: string[] = [];
  lines.push("=== Hasaki Orbit Historical Replay Probe (A0, chỉ đọc) ===");
  lines.push(
    `Cửa sổ: since >= ${report.since} | limit=${report.limit} | read_only=${report.read_only_enforced}`,
  );
  lines.push("");
  lines.push("1. Tổng quan & Đủ điều kiện verified:");
  lines.push(`  - Số run đã quét: ${report.scanned_runs}`);
  lines.push(`  - Số run đạt điều kiện verified: ${report.verified_runs}`);
  lines.push(`  - discriminating_candidate: ${report.counts.discriminating_candidate}`);
  lines.push(`  - non_inferiority_only: ${report.counts.non_inferiority_only}`);
  lines.push(`  - excluded: ${report.counts.excluded}`);
  lines.push("");
  lines.push("2. Chi tiết discriminating_candidate:");
  lines.push(
    `  - Nguồn regression_case_candidates: ${report.discriminating_breakdown.from_regression_case_candidates} | commit_pair: ${report.discriminating_breakdown.from_commit_pair_only}`,
  );
  lines.push(
    `  - Có thêm/sửa TEST_FILE: ${report.discriminating_breakdown.touches_test_file} | Không chạm TEST_FILE: ${report.discriminating_breakdown.no_test_file_change}`,
  );
  lines.push(
    `  - Phân bổ file diff: <=4: ${report.discriminating_breakdown.diff_files.lte_4} | 5..25: ${report.discriminating_breakdown.diff_files.from_5_to_25} | >25 (bị loại): ${report.discriminating_breakdown.diff_files.over_25_excluded}`,
  );
  lines.push("");
  lines.push("3. Phân bổ lý do loại (excluded):");
  const nonZeroReasons = EXCLUSION_REASONS.filter((r) => report.exclusions_by_reason[r] > 0);
  if (nonZeroReasons.length === 0) {
    lines.push("  - Không có run nào bị loại.");
  } else {
    for (const reason of nonZeroReasons) {
      lines.push(`  - ${reason}: ${report.exclusions_by_reason[reason]}`);
    }
  }
  lines.push("");
  lines.push(
    "4. Phân bổ theo (profile × role × agent_provider) vs Cổng Mục 7 (>= 30 verified) & Suite (>= 6):",
  );
  if (report.cells.length === 0) {
    lines.push("  - Không có dữ liệu.");
  } else {
    for (const row of report.by_profile_role) {
      lines.push(
        `  - [Tổng ô ${row.profile} × ${row.role}] disc=${row.discriminating}, non_inf=${row.non_inferiority_only}, excl=${row.excluded}, reg_cand=${row.regression_candidates}, touches_test=${row.touches_test_file} | >=6:${row.meets_min_suite_6 ? "YES" : "NO"} | >=30:${row.meets_gate_30 ? "YES" : "NO"}`,
      );
    }
    for (const cell of report.cells) {
      lines.push(
        `    * ${cell.profile} × ${cell.role} × ${cell.provider}: total=${cell.total}, disc=${cell.discriminating}, non_inf=${cell.non_inferiority_only}, excl=${cell.excluded}`,
      );
    }
  }
  lines.push("");
  lines.push("5. Kết luận hành động:");
  lines.push(`  - Trạng thái: ${report.conclusion.status}`);
  lines.push(`  - Mở A-PR1/A-PR2: ${report.conclusion.can_start_apr1_apr2 ? "CÓ" : "CHƯA"}`);
  lines.push(
    `  - Cần A-PR3 (hidden_test_patch): ${report.conclusion.needs_apr3_hidden_test_patch ? "CÓ" : "CHƯA XÁC NHẬN CẦN"}`,
  );
  lines.push(`  - Chi tiết: ${report.conclusion.message}`);
  lines.push("");
  lines.push("6. Không kiểm tra được bằng tĩnh ở A0 (KHÔNG tự coi là pass):");
  for (const item of report.uncheckable) {
    lines.push(`  - ${item}`);
  }

  if (report.ids) {
    lines.push("");
    lines.push("IDs theo nhóm (--list-ids):");
    lines.push(
      `  - discriminating_candidate (${report.ids.discriminating_candidate.length}): ${report.ids.discriminating_candidate.join(", ") || "(trống)"}`,
    );
    lines.push(
      `  - non_inferiority_only (${report.ids.non_inferiority_only.length}): ${report.ids.non_inferiority_only.join(", ") || "(trống)"}`,
    );
    lines.push(
      `  - excluded (${report.ids.excluded.length}): ${report.ids.excluded.join(", ") || "(trống)"}`,
    );
  }

  if (report.repositories) {
    lines.push("");
    lines.push("Phân bổ theo repository (--include-repo-names):");
    for (const r of report.repositories) {
      lines.push(
        `  - ${r.name}: total=${r.total}, disc=${r.discriminating}, non_inf=${r.non_inferiority_only}, excl=${r.excluded}`,
      );
    }
  }

  return lines.join("\n");
}

// --------------------------------------------------------------------------- DB & local Git read-only loader

interface DbRunRow {
  id: number | string;
  status: string;
  profile: string | null;
  agent_provider: string | null;
  title: string;
  inputs_description: string | null;
  wi_title: string | null;
  wi_description: string | null;
  selected_repositories: string[] | null;
  outcome: {
    verified_level?: string | null;
    ladder?: {
      tests_passed?: { state?: "proven" | "not_reached" | "unknown" } | null;
      review_passed?: { state?: "proven" | "not_reached" | "unknown" } | null;
    } | null;
  } | null;
  source_revisions: Record<string, { commit?: string | null } | null> | null;
  is_evaluation_run: boolean;
  has_questions: boolean;
  has_user_feedback: boolean;
  has_regression_or_rollback: boolean;
  has_attempt_integration_calls: boolean;
  has_non_readonly_context_tool: boolean;
}

interface DbStepRow {
  run_id: number | string;
  key: string;
  type: string;
  status: string;
  position: number;
  config: {
    independent?: unknown;
    network?: unknown;
    allow_ci_edits?: unknown;
    action?: unknown;
  } | null;
  approval: { granted?: unknown } | null;
  output: {
    scope_check?: { reapproved?: unknown } | null;
    commits?: Record<string, unknown> | null;
    tested_heads?: Record<string, unknown> | null;
    verified_heads?: Record<string, unknown> | null;
  } | null;
  effective_agent: { provider?: unknown } | null;
  attempt_provider: unknown;
}

interface DbRepoRow {
  id: number | string;
  name: string;
  provider: string;
  path: string;
  remote_slug: string;
  repository_url: string | null;
  default_branch: string;
  enabled: boolean;
}

interface DbCandidateRow {
  run_id: number | string;
  repository: string;
  base_commit: string;
  fix_commit: string;
}

interface DbWorkspaceRow {
  run_id: number | string;
  repo: string;
  created_from: string;
}

interface DbPrRow {
  run_id: number | string;
  repo: string;
  merge_commit: string | null;
  published_sha: string | null;
}

/** Accepts only lowercase 40-char hex SHAs; rejects git flag-shaped strings before any git I/O. */
export function validSha40(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const s = raw.trim().toLowerCase();
  return SHA40_RE.test(s) ? s : null;
}

interface PendingGitWork {
  factsIndex: number;
  repoPairs: Array<{ repoPath: string; baseSha: string; fixSha: string | null }>;
}

const gitEnv: NodeJS.ProcessEnv = {
  ...(config.system.path ? { PATH: config.system.path } : {}),
  ...(config.system.home ? { HOME: config.system.home } : {}),
  ...(config.system.tmpdir ? { TMPDIR: config.system.tmpdir } : {}),
  LANG: config.system.lang ?? "C.UTF-8",
  GIT_TERMINAL_PROMPT: "0",
};

async function execReadOnlyGit(repoPath: string, args: string[]): Promise<string> {
  const { stdout } = await exec(
    "git",
    ["-c", "core.hooksPath=/dev/null", "-c", "credential.helper=", "-C", repoPath, ...args],
    { timeout: PROBE_GIT_TIMEOUT_MS, maxBuffer: 2 * 1024 * 1024, env: gitEnv },
  );
  return stdout;
}

async function resolveEligibleRepoPath(
  repo: DbRepoRow | undefined,
): Promise<{ eligible: boolean; repoPath: string | null }> {
  if (
    !repo ||
    !repo.enabled ||
    repo.provider === "benchmark" ||
    SELF_REPO_NAME_RE.test(repo.name)
  ) {
    return { eligible: false, repoPath: null };
  }
  const localRepo: LocalRepository = {
    id: Number(repo.id),
    name: repo.name,
    provider: repo.provider,
    path: repo.path,
    remote_slug: repo.remote_slug,
    repository_url: repo.repository_url,
    default_branch: repo.default_branch,
  };
  let resolvedPath: string;
  try {
    resolvedPath = resolveRepoPath(localRepo);
  } catch {
    return { eligible: false, repoPath: null };
  }
  if (overlapsLiveApplication(resolvedPath) || (await isSelfRepository(localRepo))) {
    return { eligible: false, repoPath: null };
  }
  if (await directoryIsSelfRepository(resolvedPath)) {
    return { eligible: false, repoPath: null };
  }
  return { eligible: true, repoPath: resolvedPath };
}

function primaryRoleAndProvider(
  steps: readonly DbStepRow[],
  fallbackProvider: string | null,
): {
  role: ReplayRole;
  provider: string;
} {
  const coding = steps.find((s) => s.type === "coding_agent");
  const verifier = steps.find((s) => s.config?.independent === true);
  const agent = steps.find((s) => s.type === "agent" && s.config?.independent !== true);
  const primary = coding ?? verifier ?? agent;

  let role: ReplayRole = "unknown";
  if (coding) role = "coding_agent";
  else if (verifier) role = "verifier";
  else if (agent) role = "agent";

  const eff =
    typeof primary?.effective_agent?.provider === "string" && primary.effective_agent.provider
      ? primary.effective_agent.provider
      : null;
  const att =
    typeof primary?.attempt_provider === "string" && primary.attempt_provider
      ? primary.attempt_provider
      : null;

  return {
    role,
    provider: eff ?? att ?? fallbackProvider ?? "unknown",
  };
}

async function loadFactsReadOnly(
  client: PoolClient,
  since: Date,
  limit: number,
): Promise<{ facts: ReplayCandidateFacts[]; pendingGit: PendingGitWork[] }> {
  const runsResult = await client.query<DbRunRow>(
    `SELECT
       r.id,
       r.status,
       r.profile,
       r.agent_provider,
       r.title,
       r.inputs->>'description' AS inputs_description,
       w.title AS wi_title,
       w.description AS wi_description,
       r.selected_repositories,
       r.outcome,
       r.source_revisions,
       EXISTS (SELECT 1 FROM evaluation_runs e WHERE e.workflow_run_id = r.id) AS is_evaluation_run,
       EXISTS (SELECT 1 FROM workflow_questions q WHERE q.run_id = r.id) AS has_questions,
       EXISTS (SELECT 1 FROM workflow_events ev WHERE ev.run_id = r.id AND ev.kind = 'user') AS has_user_feedback,
       EXISTS (
         SELECT 1 FROM outcome_observations o
         WHERE o.kind IN ('regression_reported', 'rollback_reported')
           AND (
             o.run_id = r.id
             OR (
               o.run_id IS NULL
               AND r.work_item_id IS NOT NULL
               AND o.work_item_id = r.work_item_id
               AND o.observed_at >= COALESCE(r.finished_at, r.created_at)
             )
           )
           AND NOT EXISTS (SELECT 1 FROM outcome_observations n WHERE n.supersedes = o.id)
       ) AS has_regression_or_rollback,
       EXISTS (
         SELECT 1 FROM workflow_step_attempts a
         WHERE a.run_id = r.id
           AND jsonb_array_length(COALESCE(a.metrics->'integration_calls', '[]'::jsonb)) > 0
       ) AS has_attempt_integration_calls,
       EXISTS (
         SELECT 1 FROM agent_context_tool_calls c
         WHERE c.run_id = r.id AND NOT c.read_only
       ) AS has_non_readonly_context_tool
     FROM workflow_runs r
     LEFT JOIN work_items w ON w.id = r.work_item_id
     WHERE r.created_at >= $1
     ORDER BY r.created_at DESC, r.id DESC
     LIMIT $2`,
    [since.toISOString(), limit],
  );

  const runs = runsResult.rows;
  if (runs.length === 0) return { facts: [], pendingGit: [] };

  const runIds = runs.map((r) => Number(r.id));
  // Execute sequentially on the single READ ONLY transaction client to avoid pg single-client pipelining deprecation.
  const stepsRes = await client.query<DbStepRow>(
    `SELECT
       s.run_id, s.key, s.type, s.status, s.position, s.config, s.approval, s.output,
       a.effective_agent,
       a.metrics->'provider' AS attempt_provider
     FROM workflow_steps s
     LEFT JOIN LATERAL (
       SELECT a2.effective_agent, a2.metrics
       FROM workflow_step_attempts a2
       WHERE a2.step_id = s.id
       ORDER BY a2.id DESC
       LIMIT 1
     ) a ON TRUE
     WHERE s.run_id = ANY($1::bigint[])
     ORDER BY s.run_id, s.position, s.id`,
    [runIds],
  );
  const reposRes = await client.query<DbRepoRow>(
    `SELECT id, name, provider, path, remote_slug, repository_url, default_branch, enabled
     FROM repositories`,
  );
  const candRes = await client.query<DbCandidateRow>(
    `SELECT run_id, repository, base_commit, fix_commit
     FROM regression_case_candidates
     WHERE run_id = ANY($1::bigint[])
     ORDER BY id ASC`,
    [runIds],
  );
  const wsRes = await client.query<DbWorkspaceRow>(
    `SELECT run_id, repo, created_from
     FROM execution_workspaces
     WHERE run_id = ANY($1::bigint[])`,
    [runIds],
  );
  const prRes = await client.query<DbPrRow>(
    `SELECT run_id, repo, merge_commit, published_sha
     FROM pull_requests
     WHERE run_id = ANY($1::bigint[])
     ORDER BY id DESC`,
    [runIds],
  );

  const repoByName = new Map(reposRes.rows.map((r) => [r.name, r]));
  const repoEligibilityCache = new Map<string, { eligible: boolean; repoPath: string | null }>();
  for (const r of runs) {
    for (const name of r.selected_repositories ?? []) {
      if (!repoEligibilityCache.has(name)) {
        repoEligibilityCache.set(name, await resolveEligibleRepoPath(repoByName.get(name)));
      }
    }
  }

  const stepsByRun = new Map<number, DbStepRow[]>();
  for (const s of stepsRes.rows) {
    const id = Number(s.run_id);
    const list = stepsByRun.get(id);
    if (list) list.push(s);
    else stepsByRun.set(id, [s]);
  }

  const candByRunRepo = new Map<string, DbCandidateRow>();
  for (const c of candRes.rows) {
    const k = `${Number(c.run_id)}\0${c.repository}`;
    if (!candByRunRepo.has(k)) candByRunRepo.set(k, c);
  }

  const wsByRunRepo = new Map<string, DbWorkspaceRow>();
  for (const w of wsRes.rows) {
    wsByRunRepo.set(`${Number(w.run_id)}\0${w.repo}`, w);
  }

  const prByRunRepo = new Map<string, DbPrRow>();
  for (const p of prRes.rows) {
    const k = `${Number(p.run_id)}\0${p.repo}`;
    if (!prByRunRepo.has(k)) prByRunRepo.set(k, p);
  }

  const facts: ReplayCandidateFacts[] = [];
  const pendingGit: PendingGitWork[] = [];

  for (const r of runs) {
    const runId = Number(r.id);
    const steps = stepsByRun.get(runId) ?? [];
    const selectedRepos = r.selected_repositories ?? [];

    // Description sanitization length computed solely in memory; zero text retained on facts/report.
    const rawTitle = r.wi_title || r.title;
    const rawDesc = r.wi_description || r.inputs_description || "";
    const sanitizedLength = sanitizeRequirement(
      redactContextText([rawTitle, rawDesc].filter(Boolean).join("\n\n")),
    ).trim().length;

    const hasIndependentVerifier = steps.some((s) => s.config?.independent === true);
    const hasRejectedApproval = steps.some((s) => s.approval?.granted === false);
    const hasScopeReapproval = steps.some(
      (s) =>
        s.output?.scope_check?.reapproved !== undefined && s.output.scope_check.reapproved !== null,
    );
    const hasStepNetwork = steps.some((s) => s.config?.network === true);
    const hasAllowCiEdits = steps.some((s) => s.config?.allow_ci_edits === true);
    const hasExternalIntegrationStep = steps.some(
      (s) =>
        s.type === "integration" &&
        (!INTERNAL_INTEGRATION_ACTIONS.has(String(s.config?.action ?? "")) ||
          s.status === "FAILED"),
    );

    const { role, provider } = primaryRoleAndProvider(steps, r.agent_provider);

    let ineligibleRepo = false;
    let baseCommitPresent = selectedRepos.length > 0;
    let hasRegressionCandidate = false;
    let fixCommitPresent = false;
    let fixDiffersFromBase = false;
    const repoPairs: PendingGitWork["repoPairs"] = [];

    for (const repoName of selectedRepos) {
      const elig = repoEligibilityCache.get(repoName);
      if (!elig || !elig.eligible || !elig.repoPath) {
        ineligibleRepo = true;
      }
      const cand = candByRunRepo.get(`${runId}\0${repoName}`);
      if (cand) hasRegressionCandidate = true;
      const ws = wsByRunRepo.get(`${runId}\0${repoName}`);
      const pr = prByRunRepo.get(`${runId}\0${repoName}`);

      const baseSha =
        validSha40(r.source_revisions?.[repoName]?.commit) ??
        validSha40(cand?.base_commit) ??
        validSha40(ws?.created_from);
      if (!baseSha) {
        baseCommitPresent = false;
      }

      let stepFixSha: string | null = null;
      for (let i = steps.length - 1; i >= 0; i--) {
        const out = steps[i].output;
        stepFixSha =
          validSha40(out?.verified_heads?.[repoName]) ??
          validSha40(out?.tested_heads?.[repoName]) ??
          validSha40(out?.commits?.[repoName]);
        if (stepFixSha) break;
      }

      const fixSha =
        validSha40(cand?.fix_commit) ??
        stepFixSha ??
        validSha40(pr?.merge_commit) ??
        validSha40(pr?.published_sha);
      if (fixSha) {
        fixCommitPresent = true;
        if (baseSha && fixSha !== baseSha) fixDiffersFromBase = true;
      }

      if (elig?.eligible && elig.repoPath && baseSha) {
        repoPairs.push({ repoPath: elig.repoPath, baseSha, fixSha });
      }
    }

    const fact: ReplayCandidateFacts = {
      run_id: runId,
      profile: r.profile ?? "STANDARD",
      role,
      provider,
      run_status: r.status,
      is_evaluation_run: r.is_evaluation_run,
      has_outcome: r.outcome !== null,
      tests_passed_state: r.outcome?.ladder?.tests_passed?.state ?? null,
      has_independent_verifier: hasIndependentVerifier,
      review_passed_state: r.outcome?.ladder?.review_passed?.state ?? null,
      has_regression_or_rollback: r.has_regression_or_rollback,
      has_questions: r.has_questions,
      has_user_feedback: r.has_user_feedback,
      has_rejected_approval: hasRejectedApproval,
      has_scope_reapproval: hasScopeReapproval,
      has_step_network: hasStepNetwork,
      has_external_integration_step: hasExternalIntegrationStep,
      has_attempt_integration_calls: r.has_attempt_integration_calls,
      has_non_readonly_context_tool: r.has_non_readonly_context_tool,
      has_allow_ci_edits: hasAllowCiEdits,
      sanitized_description_length: sanitizedLength,
      selected_repositories_count: selectedRepos.length,
      has_ineligible_or_self_repository: ineligibleRepo,
      base_commit_present: baseCommitPresent,
      base_commit_in_git: false,
      has_regression_candidate: hasRegressionCandidate,
      fix_commit_present: fixCommitPresent,
      fix_commit_in_git: false,
      fix_differs_from_base: fixDiffersFromBase,
      diff_file_count: null,
      touches_test_file: null,
      selected_repositories: selectedRepos,
    };

    const idx = facts.length;
    facts.push(fact);
    if (
      !ineligibleRepo &&
      selectedRepos.length > 0 &&
      selectedRepos.length <= PROBE_MAX_REPOS &&
      baseCommitPresent &&
      repoPairs.length === selectedRepos.length
    ) {
      pendingGit.push({ factsIndex: idx, repoPairs });
    }
  }

  return { facts, pendingGit };
}

async function hydrateGitMetadata(
  facts: ReplayCandidateFacts[],
  pendingGit: readonly PendingGitWork[],
): Promise<void> {
  if (pendingGit.length === 0) return;

  // Deduplicate commit existence checks and diff pairs before executing with bounded concurrency <= 4.
  const commitKeys = new Set<string>();
  const diffKeys = new Set<string>();
  for (const item of pendingGit) {
    for (const pair of item.repoPairs) {
      commitKeys.add(`${pair.repoPath}\0${pair.baseSha}`);
      if (pair.fixSha) {
        commitKeys.add(`${pair.repoPath}\0${pair.fixSha}`);
        if (pair.fixSha !== pair.baseSha) {
          diffKeys.add(`${pair.repoPath}\0${pair.baseSha}\0${pair.fixSha}`);
        }
      }
    }
  }

  const commitExists = new Map<string, boolean>();
  await mapWithConcurrencyLimit([...commitKeys], PROBE_GIT_CONCURRENCY, async (key) => {
    const [repoPath, sha] = key.split("\0");
    if (!existsSync(join(repoPath, ".git"))) {
      commitExists.set(key, false);
      return;
    }
    try {
      await execReadOnlyGit(repoPath, ["cat-file", "-e", `${sha}^{commit}`]);
      commitExists.set(key, true);
    } catch {
      commitExists.set(key, false);
    }
  });

  const validDiffPairs = [...diffKeys].filter((key) => {
    const [repoPath, baseSha, fixSha] = key.split("\0");
    return (
      commitExists.get(`${repoPath}\0${baseSha}`) === true &&
      commitExists.get(`${repoPath}\0${fixSha}`) === true
    );
  });

  const diffResults = new Map<string, { files: number; touchesTest: boolean }>();
  await mapWithConcurrencyLimit(validDiffPairs, PROBE_GIT_CONCURRENCY, async (key) => {
    const [repoPath, baseSha, fixSha] = key.split("\0");
    try {
      const stdout = await execReadOnlyGit(repoPath, [
        "diff",
        "--name-only",
        `${baseSha}..${fixSha}`,
      ]);
      const files = stdout
        .split("\n")
        .map((s) => s.trim())
        .filter(Boolean);
      diffResults.set(key, {
        files: files.length,
        touchesTest: files.some((f) => TEST_FILE.test(f)),
      });
    } catch {
      /* Leave unset; treated as missing/unreadable diff */
    }
  });

  for (const item of pendingGit) {
    const f = facts[item.factsIndex];
    let allBaseInGit = true;
    let allFixInGit = true;
    let totalDiffFiles = 0;
    let anyDiffMeasured = false;
    let anyTestFileTouched = false;

    for (const pair of item.repoPairs) {
      if (commitExists.get(`${pair.repoPath}\0${pair.baseSha}`) !== true) {
        allBaseInGit = false;
      }
      if (pair.fixSha) {
        if (commitExists.get(`${pair.repoPath}\0${pair.fixSha}`) !== true) {
          allFixInGit = false;
        } else if (pair.fixSha === pair.baseSha) {
          anyDiffMeasured = true;
        } else {
          const diff = diffResults.get(`${pair.repoPath}\0${pair.baseSha}\0${pair.fixSha}`);
          if (diff) {
            anyDiffMeasured = true;
            totalDiffFiles += diff.files;
            if (diff.touchesTest) anyTestFileTouched = true;
          } else {
            allFixInGit = false;
          }
        }
      }
    }

    f.base_commit_in_git = allBaseInGit;
    f.fix_commit_in_git = f.fix_commit_present ? allFixInGit : false;
    if (f.fix_commit_present && allBaseInGit && allFixInGit && anyDiffMeasured) {
      f.diff_file_count = totalDiffFiles;
      f.touches_test_file = anyTestFileTouched;
    }
  }
}

export interface RunReplayProbeOptions {
  since?: Date;
  limit?: number;
  listIds?: boolean;
  includeRepoNames?: boolean;
  dbPool?: Pool;
  /** Test-only hook executed inside the BEGIN TRANSACTION READ ONLY scope before queries run. */
  _onBeforeQueriesInReadOnlyTx?: (client: PoolClient) => Promise<void>;
}

/**
 * Queries historical workflow runs inside a READ ONLY transaction with bounded statement timeout,
 * validates local commit objects and diffs read-only with bounded git concurrency, and returns an aggregate report.
 */
export async function runReplayProbe(options: RunReplayProbeOptions = {}): Promise<ProbeReport> {
  const since =
    options.since ?? new Date(Date.now() - DEFAULT_PROBE_WINDOW_DAYS * 24 * 60 * 60 * 1000);
  const limit = options.limit ?? DEFAULT_PROBE_LIMIT;
  const listIds = options.listIds ?? false;
  const includeRepoNames = options.includeRepoNames ?? false;
  const db = options.dbPool ?? pool;

  const client = await db.connect();
  let loaded: { facts: ReplayCandidateFacts[]; pendingGit: PendingGitWork[] };
  try {
    await client.query("BEGIN TRANSACTION READ ONLY");
    await client.query(`SET LOCAL statement_timeout = ${PROBE_STATEMENT_TIMEOUT_MS}`);
    if (options._onBeforeQueriesInReadOnlyTx) {
      await options._onBeforeQueriesInReadOnlyTx(client);
    }
    loaded = await loadFactsReadOnly(client, since, limit);
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }

  await hydrateGitMetadata(loaded.facts, loaded.pendingGit);

  return summarizeProbeReport({
    facts: loaded.facts,
    since,
    limit,
    listIds,
    includeRepoNames,
  });
}
