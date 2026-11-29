import type {
  ChangeRequest,
  ChangeRequestChanges,
  ChangeRequestDiscussion,
  ChangeRequestFile,
  ChangeRequestState,
  MergeReadiness,
  PipelineSummary,
  PullRequestRef,
} from "../model.ts";

/**
 * A Git hosting platform (Bitbucket, GitHub, GitLab): what the platform asks of the service that hosts a repository's
 * pull/merge requests and CI. Each host implements this one contract in its own file of this directory, under the
 * same method names, and maps the host's API onto the provider-neutral model (../model.ts). Workflow code, the chat
 * tools and the review steps only ever call these methods: nothing outside this directory knows a host's API.
 *
 * Every host can open a pull request and read one (details, changed files, discussions). The rest is optional: a host
 * that lacks a capability leaves the method out and callers answer "unsupported" for it.
 */
export interface GitHostingPlatform {
  /** Idempotent: updates the open PR for source → target if there is one. */
  openOrUpdatePullRequest(pr: {
    repo: string;
    source: string;
    target: string;
    title: string;
    description: string;
    draft: boolean;
    /** Canonical registry URL; required by hosts with several instances (GitLab), ignored by the others. */
    remoteUrl?: string | null;
  }): Promise<{
    url: string;
    created: boolean;
    note: string;
  }>;
  /** Read-only lifecycle state of an existing PR (null: not a PR, e.g. a create-PR link). */
  pullRequestState?(
    pr: PullRequestRef,
  ): Promise<{ state: string; merged_at: string | null; merge_commit: string | null } | null>;
  /** Unified read model. */
  getPullRequest?(pr: PullRequestRef): Promise<ChangeRequest>;
  pullRequestChanges?(
    pr: PullRequestRef,
    opts?: { maxFiles?: number; maxDiffBytes?: number },
  ): Promise<ChangeRequestChanges>;
  pullRequestDiscussions?(
    pr: PullRequestRef,
  ): Promise<{ discussions: ChangeRequestDiscussion[]; truncated: boolean }>;
  /** Posted by platform code paths only (never a free agent tool). */
  commentOnPullRequest?(pr: PullRequestRef, body: string): Promise<{ id: number; url: string }>;
  /** Provider mergeability + approvals + pipeline under the shared merge policy (git/model.ts). */
  mergeReadiness?(pr: PullRequestRef): Promise<MergeReadiness>;
  /** Human-triggered only: re-checks readiness and merges pinned to the checked head. */
  mergePullRequest?(
    pr: PullRequestRef,
    opts: { deleteSourceBranch: boolean },
  ): Promise<{
    merged: boolean;
    state: ChangeRequestState | null;
    merge_commit: string | null;
    reasons: string[];
  }>;
  closePullRequest?(pr: PullRequestRef): Promise<{ state: ChangeRequestState | null }>;
  /** Recent CI pipelines of a branch (`ref`) or a PR (`url`); the newest includes its jobs. */
  pipelines?(q: {
    repo: string;
    remoteUrl?: string | null;
    ref?: string;
    url?: string;
  }): Promise<{ pipelines: PipelineSummary[]; truncated: boolean }>;
  /** Default and protected branches of the repository, as the host reports them. */
  repositoryMetadata?(q: { repo: string; remoteUrl?: string | null }): Promise<{
    default_branch: string | null;
    protected_branches: string[];
    protected_branches_truncated: boolean;
    visibility: string | null;
    web_url: string | null;
  }>;
  /** Redacted tail of one CI job log. */
  jobLog?(q: {
    repo: string;
    remoteUrl?: string | null;
    jobId: number;
    tail?: number;
  }): Promise<{ log: string; truncated: boolean }>;
}

/** A changed file as a host reported it, before the caps are applied. */
export interface ReportedFile {
  path: string;
  old_path: string;
  status: ChangeRequestFile["status"];
  /** Unified diff of the file; absent when the host did not return one. */
  diff?: string;
  /** The host left the diff out although the file has one (too large, binary, collapsed). */
  diffWithheld?: boolean;
}

export const changeCaps = (opts: { maxFiles?: number; maxDiffBytes?: number } = {}) => ({
  maxFiles: Math.max(1, Math.min(1000, opts.maxFiles ?? 300)),
  maxDiffBytes: Math.max(1_000, Math.min(2_000_000, opts.maxDiffBytes ?? 200_000)),
});

/**
 * The one place the caps of a pull request's changes are applied, for every host: at most `maxFiles` files, diffs in
 * order until `maxDiffBytes` is used. `truncated` is true whenever something was left out, by the caps, by the host
 * or by pagination (`moreListed`): a cut result never reads as the complete change.
 */
export function capChangedFiles(
  reported: ReportedFile[],
  opts: { maxFiles?: number; maxDiffBytes?: number } = {},
  moreListed = false,
): ChangeRequestChanges {
  const { maxFiles, maxDiffBytes } = changeCaps(opts);
  let used = 0;
  let truncated = moreListed || reported.length > maxFiles;
  const files = reported.slice(0, maxFiles).map(({ diff, diffWithheld, ...entry }) => {
    const file: ChangeRequestFile = entry;
    if (diffWithheld) truncated = true;
    if (diff && used + diff.length <= maxDiffBytes) {
      file.diff = diff;
      used += diff.length;
    } else if (diff) truncated = true;
    return file;
  });
  return { files, truncated };
}

export type { ChangeRequestState };
