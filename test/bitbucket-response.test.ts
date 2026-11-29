import { test } from "node:test";
import assert from "node:assert/strict";
import {
  bitbucketPullRequestChanges,
  bitbucketPullRequestDiscussions,
  getBitbucketPullRequest,
  openBitbucketPullRequest,
  bitbucketPullRequestState,
  splitUnifiedDiff,
} from "../src/git/platforms/bitbucket.ts";
import { config } from "../src/config.ts";
import { githubPullRequestChanges } from "../src/git/platforms/github.ts";
import { bitbucketProvider, githubProvider, gitlabProvider } from "../src/git/provider.ts";

test("Bitbucket refuses a malformed lookup before writing a pull request", async (t) => {
  const original = { ...config.bitbucket };
  Object.assign(config.bitbucket, {
    user: "test-user",
    token: "test-token",
    allowSharedCredentials: true,
  });
  t.after(() => Object.assign(config.bitbucket, original));
  const fetch = t.mock.method(globalThis, "fetch", async () => Response.json({ values: {} }));
  await assert.rejects(
    openBitbucketPullRequest("team/repo", "feature", "Title", "Description"),
    /invalid pull request response/,
  );
  assert.equal(fetch.mock.callCount(), 1);
});

test("Bitbucket accepts nullable merge metadata and rejects a non-string status", async (t) => {
  const original = { ...config.bitbucket };
  Object.assign(config.bitbucket, {
    user: "test-user",
    token: "test-token",
    allowSharedCredentials: true,
  });
  t.after(() => Object.assign(config.bitbucket, original));
  const prUrl = "https://bitbucket.org/team/repo/pull-requests/1";
  const fetch = t.mock.method(globalThis, "fetch", async () =>
    Response.json({ state: "merged", updated_on: null, merge_commit: null }),
  );
  assert.deepEqual(await bitbucketPullRequestState("team/repo", prUrl), {
    state: "MERGED",
    merged_at: null,
    merge_commit: null,
  });
  fetch.mock.mockImplementation(async () => Response.json({ state: 1 }));
  await assert.rejects(
    bitbucketPullRequestState("team/repo", prUrl),
    /invalid pull request response/,
  );
});

const DIFF = [
  "diff --git a/app/old.go b/app/old.go",
  "--- a/app/old.go",
  "+++ b/app/old.go",
  "@@ -1 +1 @@",
  "-a",
  "+b",
  "diff --git a/app/gone.go b/app/gone.go",
  "deleted file mode 100644",
  "--- a/app/gone.go",
  "+++ /dev/null",
  "@@ -1 +0,0 @@",
  "-x",
  "diff --git a/app/new.go b/app/new.go",
  "new file mode 100644",
  "--- /dev/null",
  "+++ b/app/new.go",
  "@@ -0,0 +1 @@",
  "+y",
  "",
].join("\n");

test("a Bitbucket pull request is readable: details, changed files with their diffs, comment threads", async (t) => {
  const original = { ...config.bitbucket };
  Object.assign(config.bitbucket, { user: "u", token: "t", allowSharedCredentials: true });
  t.after(() => Object.assign(config.bitbucket, original));
  const url = "https://bitbucket.org/team/repo/pull-requests/7/diff";
  const api = "https://api.bitbucket.org/2.0/repositories/team/repo/pullrequests/7";
  const asked: Array<{ url: string; accept: string }> = [];
  t.mock.method(globalThis, "fetch", async (input: string, init: RequestInit) => {
    const accept = (init.headers as Record<string, string>).Accept;
    asked.push({ url: input, accept });
    if (input === api)
      return Response.json({
        id: 7,
        title: "Fix settlement",
        description: null,
        state: "OPEN",
        source: { branch: { name: "feature" }, commit: { hash: "abc123" } },
        destination: { branch: { name: "main" } },
        author: { display_name: "Dev" },
        links: { html: { href: "https://bitbucket.org/team/repo/pull-requests/7" } },
      });
    if (input === `${api}/diffstat?pagelen=100`)
      return Response.json({
        next: `${api}/diffstat?pagelen=100&page=2`,
        values: [
          { status: "modified", old: { path: "app/old.go" }, new: { path: "app/old.go" } },
          { status: "removed", old: { path: "app/gone.go" }, new: null },
        ],
      });
    if (input === `${api}/diffstat?pagelen=100&page=2`)
      return Response.json({
        values: [{ status: "added", old: null, new: { path: "app/new.go" } }],
      });
    if (input === `${api}/diff`) return new Response(DIFF);
    if (input === `${api}/comments?pagelen=100`)
      return Response.json({
        values: [
          {
            id: 1,
            content: { raw: "why?" },
            user: { display_name: "Rev" },
            inline: { path: "app/old.go", to: 1 },
          },
          { id: 2, content: { raw: "because" }, user: { display_name: "Dev" }, parent: { id: 1 } },
          { id: 3, content: { raw: "LGTM" }, user: { display_name: "Rev" } },
          { id: 4, deleted: true, content: { raw: "" } },
        ],
      });
    return new Response("not found", { status: 404 });
  });

  const pr = await getBitbucketPullRequest("team/repo", url);
  assert.deepEqual(
    [pr.id, pr.state, pr.source, pr.target, pr.head_sha, pr.author, pr.description],
    [7, "OPEN", "feature", "main", "abc123", "Dev", ""],
  );

  const changes = await bitbucketPullRequestChanges("team/repo", url);
  assert.equal(changes.truncated, false);
  assert.deepEqual(
    changes.files.map((f) => [f.status, f.path, !!f.diff]),
    [
      ["modified", "app/old.go", true],
      ["deleted", "app/gone.go", true],
      ["added", "app/new.go", true],
    ],
  );
  assert.match(changes.files[1].diff!, /^diff --git a\/app\/gone\.go/);
  assert.equal(asked.find((a) => a.url.endsWith("/diff"))!.accept, "text/plain");
  // The caps are reported, never silent.
  assert.equal(
    (await bitbucketPullRequestChanges("team/repo", url, { maxFiles: 2 })).truncated,
    true,
  );

  const { discussions } = await bitbucketPullRequestDiscussions("team/repo", url);
  assert.deepEqual(
    discussions.map((d) => [d.id, d.resolved, d.notes.map((n) => n.body)]),
    [
      ["1", false, ["why?", "because"]],
      ["3", null, ["LGTM"]],
    ],
  );
  assert.equal(discussions[0].notes[0].path, "app/old.go");

  await assert.rejects(
    getBitbucketPullRequest("team/repo", "https://bitbucket.org/team/repo/src/main"),
    /Not a Bitbucket pull request URL/,
  );
  assert.equal(splitUnifiedDiff(DIFF).size, 3);
});

test("every Git host can read a pull request, its diff and its discussions", () => {
  // The chat and review tools answer "unsupported" for a host that lacks one of these: none may be missing again.
  for (const provider of [bitbucketProvider, githubProvider, gitlabProvider])
    for (const capability of [
      "getPullRequest",
      "pullRequestChanges",
      "pullRequestDiscussions",
    ] as const)
      assert.equal(typeof provider[capability], "function", `${provider.name}.${capability}`);
});

test("a GitHub pull request's changed files come with their patches; a missing patch is reported", async (t) => {
  const original = { ...config.github };
  Object.assign(config.github, { token: "gh-test-token", allowSharedCredentials: true });
  t.after(() => Object.assign(config.github, original));
  const asked: string[] = [];
  t.mock.method(globalThis, "fetch", async (input: string) => {
    asked.push(input);
    return Response.json(
      input.endsWith("page=1")
        ? [
            { filename: "a.go", status: "modified", patch: "@@ -1 +1 @@\n-a\n+b" },
            { filename: "new.go", status: "added", patch: "@@ -0,0 +1 @@\n+y" },
            { filename: "gone.go", status: "removed", patch: "@@ -1 +0,0 @@\n-x" },
            { filename: "to.go", previous_filename: "from.go", status: "renamed" },
          ]
        : [],
    );
  });
  const url = "https://github.com/team/repo/pull/12";
  const changes = await githubPullRequestChanges("team/repo", url);
  assert.deepEqual(
    changes.files.map((f) => [f.status, f.path, f.old_path, !!f.diff]),
    [
      ["modified", "a.go", "a.go", true],
      ["added", "new.go", "new.go", true],
      ["deleted", "gone.go", "gone.go", true],
      ["renamed", "to.go", "from.go", false],
    ],
  );
  assert.equal(changes.truncated, false, "a pure rename has no patch and is still complete");
  assert.match(asked[0], /\/repos\/team\/repo\/pulls\/12\/files\?per_page=100&page=1$/);
  assert.equal((await githubPullRequestChanges("team/repo", url, { maxFiles: 2 })).truncated, true);
});
