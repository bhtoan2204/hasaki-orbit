import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pool } from "../src/db/pool.ts";
import { migrate } from "../src/db/migrate.ts";
import { resolveRepoPath } from "../src/repos/paths.ts";
import { expandRepoEntry } from "../src/repos/service.ts";
import { config } from "../src/config.ts";

before(() => migrate());
after(() => pool.end());

test("local checkout name survives another machine's shared layout; explicit mappings still win", () => {
  const root = join(process.env.TEST_ROOT!, "legacy-layout");
  mkdirSync(join(root, "oms-api", ".git"), { recursive: true });
  const repo = { name: "oms-api", path: "oms-src/oms-api" };
  const local = { ...config, reposRoot: root, repositories: {} };
  assert.equal(resolveRepoPath(repo, local), join(root, "oms-api"));
  assert.equal(
    resolveRepoPath(repo, { ...local, repositories: { "oms-api": "/explicit/oms-api" } }),
    "/explicit/oms-api",
  );
  mkdirSync(join(root, "oms-src", "oms-api", ".git"), { recursive: true });
  assert.equal(resolveRepoPath(repo, local), join(root, "oms-src", "oms-api"));
});

test("group discovery excludes linked worktrees without excluding primary checkouts or submodules", () => {
  const group = join(config.reposRoot, "discovery");
  mkdirSync(join(group, "primary", ".git"), { recursive: true });
  const internal = join(group, "primary", ".git", "worktrees", "topic");
  mkdirSync(internal, { recursive: true });
  writeFileSync(join(internal, "commondir"), "../..\n");
  mkdirSync(join(group, "primary-topic"), { recursive: true });
  writeFileSync(join(group, "primary-topic", ".git"), `gitdir: ${internal}\n`);
  mkdirSync(join(group, "submodule"), { recursive: true });
  writeFileSync(join(group, "submodule", ".git"), "gitdir: ../primary/.git/modules/submodule\n");
  assert.deepEqual(expandRepoEntry("discovery").sort(), [
    "discovery/primary",
    "discovery/submodule",
  ]);
});
