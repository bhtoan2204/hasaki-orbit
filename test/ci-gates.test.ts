import { test } from "node:test";
import assert from "node:assert/strict";
import { check, summarize } from "../scripts/coverage-check.ts";

const record = (file: string, lines: number[], branches: number[]) =>
  [
    `SF:${file}`,
    ...lines.map((hits, i) => `DA:${i + 1},${hits}`),
    ...branches.map((taken, i) => `BRDA:1,${i},0,${taken}`),
    "end_of_record",
  ].join("\n");

test("coverage check: per-directory floors on an lcov report", () => {
  const lcov = [
    record("/repo/src/auth/a.ts", [1, 1, 1, 1, 1, 1, 1, 1, 1, 0], [1, 1, 0, 0]),
    record("/repo/src/auth/b.ts", [1, 1, 1, 1, 1, 1, 1, 1, 1, 0], [1, 1, 1, 1]),
    record("/repo/src/other/c.ts", Array(100).fill(0), []),
  ].join("\n");
  const counts = summarize(lcov, ["src/auth", "src/authz"]);
  assert.deepEqual(counts["src/auth"].lines, [18, 20]);
  assert.deepEqual(counts["src/auth"].branches, [6, 8]);
  assert.deepEqual(check(counts, { "src/auth": { lines: 90, branches: 75 } }), []);
  assert.equal(check(counts, { "src/auth": { lines: 91, branches: 75 } }).length, 1);
  assert.deepEqual(check(counts, { "src/authz": { lines: 1, branches: 1 } }), [
    "src/authz: no coverage data",
  ]);
});

test("coverage check: reports from several test shards are merged, not averaged", () => {
  // Each shard ran different tests over the same file: a line counts as covered when any shard covered it.
  const shardA = record("src/authz/access.ts", [3, 0, 0, 0], [1, 0]);
  const shardB = record("src/authz/access.ts", [0, 2, 0, 0], [0, 0]);
  const merged = summarize([shardA, shardB], ["src/authz"]);
  assert.deepEqual(merged["src/authz"].lines, [2, 4]);
  assert.deepEqual(merged["src/authz"].branches, [1, 2]);
  assert.deepEqual(summarize([shardA], ["src/authz"])["src/authz"].lines, [1, 4]);
  // Branches of separate runs cannot be united exactly: the merged check enforces line floors only.
  const floors = { "src/authz": { lines: 50, branches: 100 } };
  assert.equal(check(merged, floors).length, 1);
  assert.deepEqual(check(merged, floors, { linesOnly: true }), []);
});
