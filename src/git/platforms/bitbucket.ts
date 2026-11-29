import { z } from "zod";
import { config } from "../../config.ts";
import { currentUserId } from "../../auth/execution.ts";
import { getUserSecret } from "../../auth/secrets.ts";
import { ignoreError } from "../../ignoreError.ts";
import type {
  ChangeRequest,
  ChangeRequestChanges,
  ChangeRequestDiscussion,
  ChangeRequestFile,
  ChangeRequestState,
} from "../model.ts";
import { capChangedFiles, changeCaps, type GitHostingPlatform } from "./platform.ts";

const API = "https://api.bitbucket.org/2.0";

/**
 * Personal credentials belong to the run owner. The process config is the explicit shared
 * service account, never another user's saved token.
 */
export async function resolveBitbucket() {
  const userId = currentUserId();
  if (userId) {
    const user = await getUserSecret(userId, "bitbucket_user");
    const token = await getUserSecret(userId, "bitbucket_token");
    if (user && token)
      return {
        user,
        token,
        workspace: config.bitbucket.workspace,
        reviewers: config.bitbucket.reviewers,
      };
    if (user || token) throw new Error("This account's Bitbucket credentials are incomplete");
  }
  const shared = config.bitbucket;
  if (shared.allowSharedCredentials === true && shared.user && shared.token)
    return {
      user: shared.user,
      token: shared.token,
      workspace: shared.workspace,
      reviewers: shared.reviewers,
    };
  return null;
}

type BitbucketCredentials = NonNullable<Awaited<ReturnType<typeof resolveBitbucket>>>;

const pullRequestLink = z.object({
  links: z.object({ html: z.object({ href: z.url({ protocol: /^https?$/ }) }) }),
});
const branch = z.object({ branch: z.object({ name: z.string().nullish() }).nullish() });
const listedPullRequest = z.object({
  id: z.number().int().positive().nullish(),
  title: z.string().nullish(),
  state: z.string().nullish(),
  source: branch.nullish(),
  destination: branch.nullish(),
  author: z.object({ display_name: z.string().nullish() }).nullish(),
  links: z.object({ html: z.object({ href: z.string().nullish() }).nullish() }).nullish(),
  updated_on: z.string().nullish(),
});
const pullRequestStateResponse = z.object({
  state: z.string().min(1),
  updated_on: z.string().nullish(),
  merge_commit: z.object({ hash: z.string().nullish() }).nullish(),
});

async function responseBody<T>(response: Response, schema: z.ZodType<T>): Promise<T> {
  const body: unknown = await response.json().catch(() => undefined);
  const parsed = schema.safeParse(body);
  if (!parsed.success) throw new Error("Bitbucket returned an invalid pull request response");
  return parsed.data;
}

async function call(
  creds: BitbucketCredentials,
  path: string,
  init: RequestInit = {},
  accept = "application/json",
) {
  // Bounded: a hung API call must not hold the step (and its lease) forever. A timed-out create may still have
  // succeeded remotely — the caller reconciles by looking up the open PR before creating another.
  const res = await fetch(API + path, {
    signal: AbortSignal.timeout(30_000),
    ...init,
    headers: {
      Authorization: "Basic " + Buffer.from(`${creds.user}:${creds.token}`).toString("base64"),
      "Content-Type": "application/json",
      Accept: accept,
    },
  });
  if (!res.ok) {
    await res.body?.cancel().catch(ignoreError("bitbucket.cancel_response_body"));
    throw new Error(
      `Bitbucket ${res.status}: check credentials and repository permissions in Integrations`,
    );
  }
  return res;
}

function repositoryReference(repo: string, workspace: string) {
  const parts = repo.split("/");
  const ws = parts.length === 2 ? parts[0] : workspace;
  const slug = parts.at(-1) ?? "";
  if (![ws, slug].every((x) => /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(x)))
    throw new Error("Invalid Bitbucket repository reference");
  return { ws, slug };
}

/**
 * Open (or update) the PR for branch -> baseBranch.
 * Without credentials we can't call the API, so return Bitbucket's "new PR" link for a human to click.
 */
export async function openBitbucketPullRequest(
  repo: string,
  branch: string,
  title: string,
  description: string,
  opts: { draft?: boolean; dest?: string } = {},
) {
  const creds = await resolveBitbucket();
  const { ws, slug } = repositoryReference(repo, creds?.workspace || config.bitbucket.workspace);
  const dest = opts.dest ?? config.baseBranch;
  if (!creds) {
    const url = `https://bitbucket.org/${ws}/${slug}/pull-requests/new?source=${encodeURIComponent(branch)}&dest=${encodeURIComponent(dest)}`;
    return {
      url,
      created: false,
      note: "No Bitbucket credentials configured: open this link to create the PR.",
    };
  }

  const q = encodeURIComponent(
    `source.branch.name="${branch}" AND destination.branch.name="${dest}" AND state="OPEN"`,
  );
  const existing = await responseBody(
    await call(creds, `/repositories/${ws}/${slug}/pullrequests?q=${q}`),
    z.object({ values: z.array(pullRequestLink.extend({ id: z.number().int().positive() })) }),
  );
  const body = JSON.stringify({
    title,
    description,
    source: { branch: { name: branch } },
    destination: { branch: { name: dest } },
    close_source_branch: false,
    ...(opts.draft ? { draft: true } : {}),
    reviewers: creds.reviewers.map((uuid) => ({ uuid })),
  });

  const [pr] = existing.values;
  if (pr) {
    const updated = await call(creds, `/repositories/${ws}/${slug}/pullrequests/${pr.id}`, {
      method: "PUT",
      body,
    });
    await updated.body?.cancel().catch(ignoreError("bitbucket.cancel_response_body"));
    return { url: pr.links.html.href, created: false, note: "Existing PR updated." };
  }
  const created = await responseBody(
    await call(creds, `/repositories/${ws}/${slug}/pullrequests`, { method: "POST", body }),
    pullRequestLink,
  );
  return { url: created.links.html.href, created: true, note: "PR created." };
}

/** Read-only: lifecycle state of one PR (OPEN / MERGED / DECLINED / SUPERSEDED) from its URL — the proof of a merge. */
export async function bitbucketPullRequestState(
  repo: string,
  url: string,
): Promise<{ state: string; merged_at: string | null; merge_commit: string | null } | null> {
  const id = url.match(/\/pull-requests\/(\d+)(?:[/?#]|$)/)?.[1];
  if (!id) return null; // a "create PR" link, not a PR
  const creds = await resolveBitbucket();
  if (!creds) throw new Error("No Bitbucket credentials for this account");
  const { ws, slug } = repositoryReference(repo, creds.workspace);
  const pr = await responseBody(
    await call(creds, `/repositories/${ws}/${slug}/pullrequests/${id}`),
    pullRequestStateResponse,
  );
  const state = pr.state.toUpperCase();
  return {
    state,
    merged_at: state === "MERGED" ? (pr.updated_on ?? null) : null,
    merge_commit: pr.merge_commit?.hash ?? null,
  };
}

/** Read-only: pull requests of a repository (optionally filtered by source branch / state). */
export async function listBitbucketPullRequests(
  repo: string,
  opts: { branch?: string; state?: string } = {},
) {
  const creds = await resolveBitbucket();
  if (!creds) throw new Error("No Bitbucket credentials for this account");
  const { ws, slug } = repositoryReference(repo, creds.workspace);
  const filters = [
    `state="${(opts.state ?? "OPEN").toUpperCase()}"`,
    ...(opts.branch ? [`source.branch.name="${opts.branch.replace(/"/g, "")}"`] : []),
  ];
  const body = await responseBody(
    await call(
      creds,
      `/repositories/${ws}/${slug}/pullrequests?pagelen=20&q=${encodeURIComponent(filters.join(" AND "))}`,
    ),
    z.object({ values: z.array(listedPullRequest) }),
  );
  return body.values.map((p) => ({
    id: p.id,
    title: p.title,
    state: p.state,
    source: p.source?.branch?.name,
    destination: p.destination?.branch?.name,
    author: p.author?.display_name,
    url: p.links?.html?.href,
    updated_on: p.updated_on,
  }));
}

// ---------------------------------------------------------------- read model of one pull request

const pullRequestDetail = z.object({
  id: z.number().int().positive(),
  title: z.string().nullish(),
  description: z.string().nullish(),
  state: z.string().min(1),
  draft: z.boolean().nullish(),
  source: z
    .object({
      branch: z.object({ name: z.string().nullish() }).nullish(),
      commit: z.object({ hash: z.string().nullish() }).nullish(),
    })
    .nullish(),
  destination: branch.nullish(),
  author: z
    .object({ display_name: z.string().nullish(), nickname: z.string().nullish() })
    .nullish(),
  links: z.object({ html: z.object({ href: z.string().nullish() }).nullish() }).nullish(),
  created_on: z.string().nullish(),
  updated_on: z.string().nullish(),
  merge_commit: z.object({ hash: z.string().nullish() }).nullish(),
});
const diffstatPage = z.object({
  next: z.string().nullish(),
  values: z.array(
    z.object({
      status: z.string().nullish(),
      old: z.object({ path: z.string().nullish() }).nullish(),
      new: z.object({ path: z.string().nullish() }).nullish(),
    }),
  ),
});
const commentPage = z.object({
  next: z.string().nullish(),
  values: z.array(
    z.object({
      id: z.number().int(),
      deleted: z.boolean().nullish(),
      content: z.object({ raw: z.string().nullish() }).nullish(),
      user: z
        .object({ display_name: z.string().nullish(), nickname: z.string().nullish() })
        .nullish(),
      created_on: z.string().nullish(),
      parent: z.object({ id: z.number().int() }).nullish(),
      inline: z
        .object({
          path: z.string().nullish(),
          to: z.number().nullish(),
          from: z.number().nullish(),
        })
        .nullish(),
      resolution: z.unknown().nullish(),
    }),
  ),
});

const STATES: readonly ChangeRequestState[] = ["OPEN", "MERGED", "DECLINED", "SUPERSEDED"];

/** The pull request a URL names, with the caller's own credentials and the repository it must belong to. */
async function pullRequestTarget(repo: string, url: string) {
  const id = url.match(/\/pull-requests\/(\d+)(?:[/?#]|$)/)?.[1];
  if (!id) throw new Error("Not a Bitbucket pull request URL");
  const creds = await resolveBitbucket();
  if (!creds)
    throw new Error("No Bitbucket credentials for this account: connect Bitbucket in Integrations");
  const { ws, slug } = repositoryReference(repo, creds.workspace);
  return { creds, base: `/repositories/${ws}/${slug}/pullrequests/${id}` };
}

/** Follows `next` links of a paginated collection, at most `maxPages` pages; `truncated` when more remained. */
async function pages<T>(
  creds: BitbucketCredentials,
  first: string,
  schema: z.ZodType<{ next?: string | null; values: T[] }>,
  maxPages: number,
) {
  const items: T[] = [];
  let path: string | null = first;
  for (let page = 0; path && page < maxPages; page++) {
    const body: { next?: string | null; values: T[] } = await responseBody(
      await call(creds, path),
      schema,
    );
    items.push(...body.values);
    // `next` is an absolute URL of this same API.
    path = body.next?.startsWith(API) ? body.next.slice(API.length) : null;
  }
  return { items, truncated: !!path };
}

/** Read-only: one pull request (state, branches, head commit). */
export async function getBitbucketPullRequest(repo: string, url: string): Promise<ChangeRequest> {
  const { creds, base } = await pullRequestTarget(repo, url);
  const pr = await responseBody(await call(creds, base), pullRequestDetail);
  const state = pr.state.toUpperCase() as ChangeRequestState;
  return {
    id: pr.id,
    url: pr.links?.html?.href ?? url,
    title: pr.title ?? "",
    description: pr.description ?? "",
    state: STATES.includes(state) ? state : "OPEN",
    draft: pr.draft === true,
    source: pr.source?.branch?.name ?? "",
    target: pr.destination?.branch?.name ?? "",
    author: pr.author?.display_name ?? pr.author?.nickname ?? null,
    head_sha: pr.source?.commit?.hash ?? null,
    created_at: pr.created_on ?? null,
    updated_at: pr.updated_on ?? null,
    merged_at: state === "MERGED" ? (pr.updated_on ?? null) : null,
    merge_commit: pr.merge_commit?.hash ?? null,
  };
}

const FILE_STATUS: Record<string, ChangeRequestFile["status"]> = {
  added: "added",
  removed: "deleted",
  renamed: "renamed",
};

/** The unified diff of a pull request, split per file by its `diff --git` headers and keyed by the new path. */
export function splitUnifiedDiff(diff: string): Map<string, string> {
  const byPath = new Map<string, string>();
  for (const part of diff.split(/^(?=diff --git )/m)) {
    const header = /^diff --git a\/(.+?) b\/(.+)$/m.exec(part);
    if (!header) continue;
    // A deleted file has no new side: its diff is kept under the old path.
    const deleted = /^\+\+\+ \/dev\/null$/m.test(part);
    byPath.set(deleted ? header[1] : header[2], part);
  }
  return byPath;
}

/** Read-only: changed files with unified diffs, capped by file count and total diff bytes. */
export async function bitbucketPullRequestChanges(
  repo: string,
  url: string,
  opts: { maxFiles?: number; maxDiffBytes?: number } = {},
): Promise<ChangeRequestChanges> {
  const { creds, base } = await pullRequestTarget(repo, url);
  const { maxFiles } = changeCaps(opts);
  const stat = await pages(
    creds,
    `${base}/diffstat?pagelen=100`,
    diffstatPage,
    Math.ceil(maxFiles / 100),
  );
  const diffs = splitUnifiedDiff(
    await (await call(creds, `${base}/diff`, {}, "text/plain")).text(),
  );
  return capChangedFiles(
    stat.items.map((entry) => {
      const path = entry.new?.path ?? entry.old?.path ?? "";
      const old_path = entry.old?.path ?? path;
      return {
        path,
        old_path,
        status: FILE_STATUS[entry.status ?? ""] ?? "modified",
        diff: diffs.get(path) ?? diffs.get(old_path),
      };
    }),
    opts,
    stat.truncated,
  );
}

/** Read-only: review comments grouped into threads (a reply belongs to the thread of its root comment). */
export async function bitbucketPullRequestDiscussions(
  repo: string,
  url: string,
): Promise<{ discussions: ChangeRequestDiscussion[]; truncated: boolean }> {
  const { creds, base } = await pullRequestTarget(repo, url);
  const { items, truncated } = await pages(creds, `${base}/comments?pagelen=100`, commentPage, 10);
  const parentOf = new Map(items.map((c) => [c.id, c.parent?.id ?? null]));
  const rootOf = (id: number) => {
    let at = id;
    for (let hops = 0; hops < 50; hops++) {
      const parent = parentOf.get(at);
      if (parent == null) break;
      at = parent;
    }
    return at;
  };
  const threads = new Map<number, ChangeRequestDiscussion>();
  for (const c of items) {
    if (c.deleted) continue;
    const root = rootOf(c.id);
    let thread = threads.get(root);
    if (!thread) threads.set(root, (thread = { id: String(root), resolved: null, notes: [] }));
    // Only inline threads can be resolved on Bitbucket; a general comment has no resolution state.
    if (c.id === root && c.inline) thread.resolved = c.resolution != null;
    thread.notes.push({
      id: c.id,
      author: c.user?.display_name ?? c.user?.nickname ?? null,
      body: c.content?.raw ?? "",
      created_at: c.created_on ?? null,
      path: c.inline?.path ?? null,
      line: c.inline?.to ?? c.inline?.from ?? null,
      system: false,
    });
  }
  return { discussions: [...threads.values()], truncated };
}

/** Bitbucket Cloud as a Git hosting platform (./platform.ts). */
export const bitbucketPlatform: GitHostingPlatform = {
  openOrUpdatePullRequest: (pr) =>
    openBitbucketPullRequest(pr.repo, pr.source, pr.title, pr.description, {
      draft: pr.draft,
      dest: pr.target,
    }),
  pullRequestState: (pr) => bitbucketPullRequestState(pr.repo, pr.url),
  getPullRequest: (pr) => getBitbucketPullRequest(pr.repo, pr.url),
  pullRequestChanges: (pr, opts) => bitbucketPullRequestChanges(pr.repo, pr.url, opts),
  pullRequestDiscussions: (pr) => bitbucketPullRequestDiscussions(pr.repo, pr.url),
};
