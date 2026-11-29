/**
 * `npm run test:changed [-- --base <ref>] [--list] [--unit|--integration]`: run only the tests a change can affect.
 *
 * The whole suite (about 1,600 unit and 1,300 integration tests) takes minutes; most changes touch a few modules. This
 * follows imports backwards from the changed files (working tree against HEAD, or against --base) to the test files
 * that load them, directly or through other modules, and runs just those: unit files with the unit runner, integration
 * files on one shared test cluster.
 *
 * It runs everything when the change is to something every test depends on (package files, the test harness,
 * tsconfig), and every integration test when a migration changed. A test that reads another file as text (not an
 * import) is not followed: CI still runs the whole suite, this is the fast loop before it.
 */
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { availableParallelism } from "node:os";
import { dirname, join, normalize } from "node:path";

const root = join(import.meta.dirname, "..");
const args = process.argv.slice(2);
const flag = (name: string) => args.includes(name);
const option = (name: string) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);

const git = (...a: string[]) =>
  spawnSync("git", a, { cwd: root, encoding: "utf8" })
    .stdout.split("\n")
    .map((l) => l.trim())
    .filter(Boolean);

const SOURCE = /\.(ts|tsx|mjs)$/;
function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(join(root, dir))) {
    if (name === "node_modules" || name === "dist" || name.startsWith(".")) continue;
    const rel = `${dir}/${name}`;
    if (statSync(join(root, rel)).isDirectory()) walk(rel, out);
    else if (SOURCE.test(name)) out.push(rel);
  }
  return out;
}

/** Everything that `from` imports from this repository (static, dynamic and side-effect imports). */
function importsOf(from: string, files: Set<string>): string[] {
  const text = readFileSync(join(root, from), "utf8");
  const out: string[] = [];
  for (const m of text.matchAll(/(?:from\s+|import\s*\(\s*|import\s+)["']([^"']+)["']/g)) {
    if (!m[1].startsWith(".")) continue;
    const target = normalize(join(dirname(from), m[1])).replaceAll("\\", "/");
    for (const candidate of [target, `${target}.ts`, `${target}.tsx`, `${target}/index.ts`])
      if (files.has(candidate)) {
        out.push(candidate);
        break;
      }
  }
  return out;
}

const all = new Set(
  ["src", "web/src", "shared", "test", "scripts"]
    .filter((d) => existsSync(join(root, d)))
    .flatMap((d) => walk(d)),
);
const importers = new Map<string, Set<string>>();
for (const file of all)
  for (const dep of importsOf(file, all)) {
    if (!importers.has(dep)) importers.set(dep, new Set());
    importers.get(dep)!.add(file);
  }

const base = option("--base");
const changed = [
  ...new Set([
    ...git("diff", "--name-only", base ? `${base}...HEAD` : "HEAD"),
    ...(base ? git("diff", "--name-only", "HEAD") : []),
    ...git("ls-files", "--others", "--exclude-standard"),
  ]),
];

// Unit and system tests share a runner (no database); system tests are the ones that start real toolchains.
const isUnit = (f: string) => /^test\/[^/]+\.(test|system)\.ts$/.test(f);
const isIntegration = (f: string) => /^test\/[^/]+\.integration\.ts$/.test(f);
const everyTest = [...all].filter((f) => isUnit(f) || isIntegration(f)).sort();

/** Changes every test depends on. */
const GLOBAL =
  /^(package-lock\.json|tsconfig\.json|test\/(env|setup|pg-cluster|run-integration)\.ts)$/;
const selected = new Set<string>();
let reason = "";
if (changed.some((f) => GLOBAL.test(f))) {
  reason = `${changed.find((f) => GLOBAL.test(f))} changed: every test`;
  for (const t of everyTest) selected.add(t);
} else {
  if (changed.some((f) => f.startsWith("migrations/"))) {
    reason = "a migration changed: every integration test";
    for (const t of everyTest.filter(isIntegration)) selected.add(t);
  }
  const seen = new Set<string>();
  const queue = changed.filter((f) => all.has(f));
  while (queue.length) {
    const file = queue.pop()!;
    if (seen.has(file)) continue;
    seen.add(file);
    if (isUnit(file) || isIntegration(file)) selected.add(file);
    for (const importer of importers.get(file) ?? []) queue.push(importer);
  }
}

let unit = [...selected].filter(isUnit).sort();
let integration = [...selected].filter(isIntegration).sort();
if (flag("--unit")) integration = [];
if (flag("--integration")) unit = [];

console.log(
  `${changed.length} changed file(s) → ${unit.length}/${everyTest.filter(isUnit).length} unit and ` +
    `${integration.length}/${everyTest.filter(isIntegration).length} integration test file(s)${reason ? ` (${reason})` : ""}`,
);
if (flag("--list")) {
  for (const f of [...unit, ...integration]) console.log(f);
  process.exit(0);
}
if (!unit.length && !integration.length) {
  console.log("Nothing to run: no test loads what changed.");
  process.exit(0);
}

const node = (a: string[]) =>
  spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", ...a], {
    cwd: root,
    stdio: "inherit",
  }).status ?? 1;
const reporter = ["--test-reporter=dot", "--test-reporter-destination=stdout"];
let status = 0;
if (unit.length) status ||= node(["--import", "./test/env.ts", "--test", ...reporter, ...unit]);
if (integration.length)
  status ||= node([
    "test/run-integration.ts",
    `--test-concurrency=${Math.max(2, availableParallelism() - 2)}`,
    ...reporter,
    ...integration,
  ]);
process.exit(status);
