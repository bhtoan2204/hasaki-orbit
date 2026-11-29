import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { pool, one } from "../src/db/pool.ts";
import { migrate } from "../src/db/migrate.ts";
import { knowledge } from "../src/knowledge/service.ts";

/** Saving an item must not move its text around unless the text is what changed. */
const KEY = "save-test.long-guide";
const TEXT = "# Guide\n" + "line of a long document\n".repeat(2500); // about 60 kB

before(async () => {
  await migrate();
  await knowledge.create({
    key: KEY,
    title: "Long guide",
    category: "coding_standard",
    scope_type: "GLOBAL",
    content: TEXT,
    change_note: "seed",
  });
});
after(() => pool.end());

const versionOf = async () =>
  Number(
    (await one<{ v: number }>(
      pool,
      "SELECT current_version AS v FROM knowledge_items WHERE key = $1",
      [KEY],
    ))!.v,
  );

test("the item can be read without the text of its versions", async () => {
  const light = (await knowledge.get(KEY, undefined, null, { content: false }))!;
  assert.equal(light.versions.length, 1);
  assert.equal("content" in light.versions[0], false);
  assert.equal(Number(light.versions[0].content_length), TEXT.length);
  assert.ok(JSON.stringify(light).length < 5000, "kilobytes, not the document");
  const full = (await knowledge.get(KEY))!;
  assert.equal(full.versions[0].content, TEXT);
  assert.deepEqual(light.versions[0].metadata, full.versions[0].metadata);
});

test("a save that changes a switch, or sends the same text back, creates no version", async () => {
  await knowledge.updateWithoutReload(KEY, { enforced: true });
  assert.equal(await versionOf(), 1);
  // What the edit page sends: every field, the unchanged text included.
  await knowledge.updateWithoutReload(KEY, { enforced: false, content: TEXT, title: "Long guide" });
  assert.equal(await versionOf(), 1);
  assert.equal((await knowledge.get(KEY))!.enforced, false);
});

test("changed text is a new version; changed metadata alone carries the text over", async () => {
  await knowledge.updateWithoutReload(KEY, { content: TEXT + "one more line\n" });
  assert.equal(await versionOf(), 2);
  await knowledge.updateWithoutReload(KEY, { metadata: { description: "now described" } });
  assert.equal(await versionOf(), 3);
  const item = (await knowledge.get(KEY))!;
  assert.equal(item.versions[0].content, TEXT + "one more line\n", "the text was kept");
  assert.equal(item.versions[0].metadata.description, "now described");
});
