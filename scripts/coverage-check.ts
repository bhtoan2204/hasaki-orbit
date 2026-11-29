/**
 * `node scripts/coverage-check.ts [lcov-file-or-directory ...]`: per-directory line and branch coverage floors,
 * configured in scripts/coverage-thresholds.json. Node's own thresholds are global only.
 *
 * Several reports are merged first (a line is covered when ANY report covered it): CI collects coverage in each test
 * shard and checks the LINE floors once, instead of running the whole suite again for coverage alone.
 *
 * `--lines-only` is for that merged check. lcov does not say which branch a BRDA record is (V8 numbers a file's
 * branches per run, and only inside functions that ran), so branches of separate runs cannot be united exactly: the
 * merged figure came out 2.5 points below the single-run one. Branch floors are therefore checked only on a report of
 * one complete run (`npm run test:coverage`, the scheduled coverage workflow).
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

export interface Counts {
  lines: [hit: number, found: number];
  branches: [hit: number, found: number];
}

type FileCoverage = { lines: Map<string, number>; branches: Map<string, number> };

/** Per file: executions of every line (DA) and branch (BRDA), summed over the reports. */
export function merge(reports: string[]): Map<string, FileCoverage> {
  const files = new Map<string, FileCoverage>();
  for (const lcov of reports) {
    let current: FileCoverage | null = null;
    /** How many branches of the current file were already read on each line, in this report. */
    let seen = new Map<string, number>();
    for (const line of lcov.split("\n")) {
      if (line.startsWith("SF:")) {
        seen = new Map();
        const name = line.slice(3).replaceAll("\\", "/");
        current = files.get(name) ?? { lines: new Map(), branches: new Map() };
        files.set(name, current);
      } else if (current && line.startsWith("DA:")) {
        const [no, hits] = line.slice(3).split(",");
        current.lines.set(no, (current.lines.get(no) ?? 0) + (Number(hits) || 0));
      } else if (current && line.startsWith("BRDA:")) {
        // V8 numbers a file's branches per run, and only inside functions that ran, so the block number of one
        // report means nothing in another. A branch is identified by its line and its order on that line.
        const parts = line.slice(5).split(",");
        const nth = (seen.get(parts[0]) ?? 0) + 1;
        seen.set(parts[0], nth);
        const key = `${parts[0]}#${nth}`;
        current.branches.set(key, (current.branches.get(key) ?? 0) + (Number(parts[3]) || 0));
      }
    }
  }
  return files;
}

/** Lines and branches hit / found over every file whose repo-relative path is under one of `dirs`. */
export function summarize(lcov: string | string[], dirs: string[]): Record<string, Counts> {
  const out: Record<string, Counts> = {};
  for (const dir of dirs) out[dir] = { lines: [0, 0], branches: [0, 0] };
  /** Adds one file's records to a [hit, found] pair. */
  const add = (into: [number, number], executions: Iterable<number>) => {
    for (const n of executions) {
      into[1]++;
      if (n > 0) into[0]++;
    }
  };
  for (const [name, file] of merge(Array.isArray(lcov) ? lcov : [lcov]))
    for (const dir of dirs.filter((d) => name.includes(`/${d}/`) || name.startsWith(`${d}/`))) {
      add(out[dir].lines, file.lines.values());
      add(out[dir].branches, file.branches.values());
    }
  return out;
}

const pct = ([hit, found]: [number, number]) => (found ? (100 * hit) / found : 0);

export function check(
  counts: Record<string, Counts>,
  floors: Record<string, { lines: number; branches: number }>,
  options: { linesOnly?: boolean } = {},
) {
  const failures: string[] = [];
  for (const [dir, floor] of Object.entries(floors)) {
    const c = counts[dir];
    if (!c || c.lines[1] === 0) {
      failures.push(`${dir}: no coverage data`);
      continue;
    }
    const lines = pct(c.lines);
    const branches = pct(c.branches);
    if (lines < floor.lines) failures.push(`${dir}: lines ${lines.toFixed(2)}% < ${floor.lines}%`);
    if (!options.linesOnly && branches < floor.branches)
      failures.push(`${dir}: branches ${branches.toFixed(2)}% < ${floor.branches}%`);
  }
  return failures;
}

/** Report files named on the command line; a directory stands for every .info file below it. */
function reportFiles(args: string[]): string[] {
  const out: string[] = [];
  const walk = (path: string) => {
    if (!existsSync(path)) return;
    if (statSync(path).isDirectory()) for (const name of readdirSync(path)) walk(join(path, name));
    else if (path.endsWith(".info")) out.push(path);
  };
  for (const arg of args) walk(arg);
  return out;
}

if (import.meta.main) {
  const root = join(import.meta.dirname, "..");
  const linesOnly = process.argv.includes("--lines-only");
  const args = process.argv.slice(2).filter((a) => !a.startsWith("--"));
  const files = reportFiles(args.length ? args : [join(root, ".coverage")]);
  if (!files.length) {
    console.error("no lcov report found");
    process.exit(1);
  }
  const config = JSON.parse(
    readFileSync(join(import.meta.dirname, "coverage-thresholds.json"), "utf8"),
  );
  const counts = summarize(
    files.map((f) => readFileSync(f, "utf8")),
    Object.keys(config.floors),
  );
  console.log(`${files.length} report(s)${linesOnly ? " merged, line floors only" : ""}`);
  for (const [dir, c] of Object.entries(counts))
    console.log(
      linesOnly
        ? `${dir}: lines ${pct(c.lines).toFixed(2)}%`
        : `${dir}: lines ${pct(c.lines).toFixed(2)}% branches ${pct(c.branches).toFixed(2)}%`,
    );
  if (!linesOnly && files.length > 1) {
    console.error(
      "branch floors need the report of one complete run; pass --lines-only for merged shard reports",
    );
    process.exit(1);
  }
  const failures = check(counts, config.floors, { linesOnly });
  if (failures.length) {
    console.error(`coverage below the floor:\n  ${failures.join("\n  ")}`);
    process.exit(1);
  }
}
