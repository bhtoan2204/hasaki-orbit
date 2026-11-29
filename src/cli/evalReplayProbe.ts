/**
 * Read-only CLI probe (A0) over historical workflow runs to estimate feasible discriminating and
 * non-inferiority replay candidates before investing in A-PR1/A-PR2/A-PR3.
 * Never calls models, never runs repository test commands, never writes database tables.
 */
import { parseArgs } from "node:util";
import { pool } from "../db/pool.ts";
import {
  DEFAULT_PROBE_LIMIT,
  DEFAULT_PROBE_WINDOW_DAYS,
  formatProbeText,
  runReplayProbe,
} from "../eval/replayProbe.ts";

const MAX_PROBE_LIMIT = 10_000;
export const USAGE =
  "Usage: eval:replay-probe [--since <YYYY-MM-DD|Nd>] [--limit <1..10000>] [--json] [--list-ids] [--include-repo-names]";

export interface ProbeCliOptions {
  since: Date;
  limit: number;
  json: boolean;
  listIds: boolean;
  includeRepoNames: boolean;
  help: boolean;
}

function parseSinceValue(raw: string, now: Date): Date {
  const rel = /^([1-9]\d*)d$/.exec(raw.trim());
  if (rel) {
    const days = Number(rel[1]);
    return new Date(now.getTime() - days * 86_400_000);
  }
  const iso = /^\d{4}-\d{2}-\d{2}(?:T.*)?$/.test(raw.trim()) ? new Date(raw.trim()) : new Date(NaN);
  if (Number.isNaN(iso.getTime())) {
    throw new Error(`invalid --since ${raw}`);
  }
  return iso;
}

export function parseProbeArgs(args: string[], now = new Date()): ProbeCliOptions {
  const { values } = parseArgs({
    args,
    options: {
      since: { type: "string" },
      limit: { type: "string" },
      json: { type: "boolean" },
      "list-ids": { type: "boolean" },
      "include-repo-names": { type: "boolean" },
      help: { type: "boolean", short: "h" },
    },
    strict: true,
    allowPositionals: false,
  });

  const since = values.since
    ? parseSinceValue(values.since, now)
    : new Date(now.getTime() - DEFAULT_PROBE_WINDOW_DAYS * 86_400_000);

  let limit = DEFAULT_PROBE_LIMIT;
  if (values.limit !== undefined) {
    if (!/^\d+$/.test(values.limit)) throw new Error(`invalid --limit ${values.limit}`);
    limit = Number(values.limit);
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_PROBE_LIMIT) {
      throw new Error(`invalid --limit ${values.limit}`);
    }
  }

  return {
    since,
    limit,
    json: values.json ?? false,
    listIds: values["list-ids"] ?? false,
    includeRepoNames: values["include-repo-names"] ?? false,
    help: values.help ?? false,
  };
}

if (process.argv[1]?.endsWith("evalReplayProbe.ts")) {
  let options: ProbeCliOptions | undefined;
  try {
    options = parseProbeArgs(process.argv.slice(2));
  } catch (error) {
    console.error(`${(error as Error).message}\n${USAGE}`);
    process.exitCode = 2;
  }
  try {
    if (options?.help) {
      console.log(USAGE);
    } else if (options) {
      const report = await runReplayProbe({
        since: options.since,
        limit: options.limit,
        listIds: options.listIds,
        includeRepoNames: options.includeRepoNames,
      });
      console.log(options.json ? JSON.stringify(report, null, 2) : formatProbeText(report));
    }
  } finally {
    await pool.end();
  }
}
