import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { pool } from "../src/db/pool.ts";
import { migrate } from "../src/db/migrate.ts";
import { createUser } from "../src/auth/users.ts";
import { knowledge } from "../src/knowledge/service.ts";
import { reviewMemory } from "../src/knowledge/memory.ts";
import { visibleKnowledge } from "../src/knowledge/visibility.ts";
import { decideShare, listShareRequests, requestShare } from "../src/knowledge/teamShare.ts";
import { repositories } from "../src/repos/service.ts";
import { setRepositoryAccess } from "../src/repos/access.ts";

const ids: Record<string, number> = {};
before(async () => {
  await migrate();
  for (const [name, role] of [
    ["share-admin", "admin"],
    ["share-a", "dev"],
    ["share-b", "dev"],
    ["share-c", "tester"],
  ] as const)
    ids[name] = Number(
      (await createUser({ username: name, password: `${name}-password`, role })).id,
    );
  await repositories.upsert("share-repo", { projects: ["OMS"] });
  // A and B read the repository; C does not.
  for (const user of ["share-a", "share-b"])
    await setRepositoryAccess(
      (await repositories.get("share-repo"))!,
      ids[user],
      "read",
      ids["share-admin"],
    );
});
after(() => pool.end());

const memory = (key: string, owner: number) =>
  knowledge.create({
    key,
    category: "task_memory",
    scope_type: "REPOSITORY",
    scope_ref: "share-repo",
    title: `Lesson ${key}`,
    content: "The stock sync must retry on a 409 from the warehouse API.",
    applicability: { repos: ["share-repo"] },
    metadata: { load: "on_demand", memory: { trust: "unverified", repo: "share-repo", run_id: 1 } },
    created_by: "memory extraction",
    ownerId: owner,
  });
const sees = async (user: string, key: string) =>
  (await visibleKnowledge(ids[user], knowledge.candidates(pool, ids[user]))).some(
    (k) => k.key === key,
  );

test("a learned lesson reaches the team only after its owner offers it and an administrator approves, and only for readers of its repository", async () => {
  const key = "memory.run-1.share-repo.conclusions";
  await memory(key, ids["share-a"]);

  // Unreviewed agent conclusions cannot be offered; someone else's item cannot be offered at all.
  await assert.rejects(requestShare(key, ids["share-a"]), /approve this memory item yourself/);
  await reviewMemory(key, "approve", "share-a", ids["share-a"]);
  await assert.rejects(requestShare(key, ids["share-b"]), /not found/);
  assert.equal(await sees("share-a", key), true);
  assert.equal(await sees("share-b", key), false, "private until an administrator decides");

  const request = await requestShare(key, ids["share-a"], "useful for everyone on OMS");
  assert.deepEqual(
    [request.status, request.repository, request.requested_by],
    ["pending", "share-repo", "share-a"],
  );
  assert.match(request.content ?? "", /retry on a 409/);
  await assert.rejects(requestShare(key, ids["share-a"]), /already waiting/);
  assert.equal(await sees("share-b", key), false, "a pending request shares nothing");
  // Administrators see every request, everyone else only their own.
  assert.equal((await listShareRequests(ids["share-admin"], true)).length, 1);
  assert.equal((await listShareRequests(ids["share-b"], false)).length, 0);

  const approved = await decideShare(request.id, "approve", ids["share-admin"]);
  assert.deepEqual([approved.status, approved.decided_by], ["approved", "share-admin"]);
  assert.equal(await sees("share-a", key), true, "the owner keeps using it");
  assert.equal(await sees("share-b", key), true, "a teammate who reads the repository gets it");
  assert.equal(await sees("share-c", key), false, "no repository access, no lesson");
  await assert.rejects(decideShare(request.id, "reject", ids["share-admin"]), /already decided/);
});

test("a declined request leaves the lesson private and can be offered again", async () => {
  const key = "memory.run-2.share-repo.conclusions";
  await memory(key, ids["share-a"]);
  await reviewMemory(key, "approve", "share-a", ids["share-a"]);
  const first = await requestShare(key, ids["share-a"]);
  const declined = await decideShare(first.id, "reject", ids["share-admin"], "too specific");
  assert.deepEqual([declined.status, declined.comment], ["rejected", "too specific"]);
  assert.equal(await sees("share-b", key), false);
  assert.equal((await requestShare(key, ids["share-a"])).status, "pending");
});
