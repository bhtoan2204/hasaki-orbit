import { pool, q } from "../db/pool.ts";
import { log } from "../logging.ts";
import type { ClaudeAuth } from "./claudeAuth.ts";

/** What a Claude session reports about the subscription window it is counted in (SDKRateLimitInfo). */
export interface ClaudeRateLimitInfo {
  status: "allowed" | "allowed_warning" | "rejected";
  /** Epoch seconds. */
  resetsAt?: number;
  rateLimitType?: string;
  /** Fraction of the window used, 0–1. */
  utilization?: number;
}

const WRITE_EVERY_MS = 60_000;
const lastWrite = new Map<string, { at: number; value: string }>();

/**
 * Remember the limit state of a user's own Claude login. Best effort and never awaited by the session: a failed write
 * only leaves the Usage page with an older reading. The worker's shared login belongs to no user and is not recorded.
 */
export function noteClaudeRateLimit(auth: ClaudeAuth, info: ClaudeRateLimitInfo | undefined) {
  if (auth.source !== "user" || !info?.status) return;
  const type = info.rateLimitType ?? "unknown";
  const utilization =
    typeof info.utilization === "number" && Number.isFinite(info.utilization)
      ? Math.max(0, Math.min(1, info.utilization))
      : null;
  const resetsAt =
    typeof info.resetsAt === "number" && info.resetsAt > 0 ? new Date(info.resetsAt * 1000) : null;
  const key = `${auth.userId}:${type}`;
  const value = JSON.stringify([info.status, utilization, resetsAt?.getTime() ?? null]);
  const last = lastWrite.get(key);
  if (last && last.value === value && Date.now() - last.at < WRITE_EVERY_MS) return;
  lastWrite.set(key, { at: Date.now(), value });
  if (lastWrite.size > 5000) lastWrite.delete(lastWrite.keys().next().value!);
  q(
    pool,
    `INSERT INTO claude_rate_limits (user_id, limit_type, status, utilization, resets_at)
     VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (user_id, limit_type) DO UPDATE
       SET status = excluded.status, utilization = COALESCE(excluded.utilization, claude_rate_limits.utilization),
           resets_at = COALESCE(excluded.resets_at, claude_rate_limits.resets_at), observed_at = now()`,
    [auth.userId, type, info.status, utilization, resetsAt],
  ).catch((e) => {
    lastWrite.delete(key);
    log.warn("claude rate limit not recorded", { error: String((e as Error).message) });
  });
}

const DAY_OPTIONS = [1, 7, 30, 90] as const;

export interface UsageScope {
  ownerId: number;
  /** Administrator support view: every user. */
  all: boolean;
}

interface UsageRow {
  owner_id: number;
  username: string | null;
  bucket: Date;
  provider: string | null;
  model: string | null;
  source: "workflow" | "chat";
  invocations: number;
  input_tokens: number | null;
  output_tokens: number | null;
  cache_read_tokens: number | null;
  cache_creation_tokens: number | null;
  reported_cost_usd: number | null;
}

const FIELDS = [
  "input_tokens",
  "output_tokens",
  "cache_read_tokens",
  "cache_creation_tokens",
  "reported_cost_usd",
] as const;
type Totals = { invocations: number } & Record<(typeof FIELDS)[number], number | null>;

const emptyTotals = (): Totals => ({
  invocations: 0,
  input_tokens: null,
  output_tokens: null,
  cache_read_tokens: null,
  cache_creation_tokens: null,
  reported_cost_usd: null,
});

/** Unreported values stay null (unknown), never zero: a provider that reports no cost has no cost total. */
function add(into: Totals, row: UsageRow) {
  into.invocations += Number(row.invocations);
  for (const f of FIELDS) if (row[f] != null) into[f] = (into[f] ?? 0) + Number(row[f]);
}

function rollup<K extends string>(rows: UsageRow[], key: (r: UsageRow) => string, name: K) {
  const groups = new Map<string, Totals>();
  for (const r of rows) {
    const k = key(r);
    if (!groups.has(k)) groups.set(k, emptyTotals());
    add(groups.get(k)!, r);
  }
  return [...groups].map(([k, totals]) => ({ [name]: k, ...totals }) as Record<K, string> & Totals);
}

export function usageTimezone(raw: string | null | undefined) {
  const timezone = raw || "Asia/Ho_Chi_Minh";
  try {
    new Intl.DateTimeFormat("en", { timeZone: timezone }).format(new Date());
    return timezone;
  } catch {
    return "Asia/Ho_Chi_Minh";
  }
}

/**
 * Agent usage of one user (or of everyone, for an administrator): what the providers reported for workflow steps and
 * chat turns, per day, model and source, plus the subscription limit state of the user's own Claude login.
 * Costs are the providers' estimates, not a bill: a subscription is not charged per token.
 */
export async function accountUsage(
  scope: UsageScope,
  options: { days?: number; timezone?: string | null } = {},
) {
  const days = DAY_OPTIONS.includes(options.days as (typeof DAY_OPTIONS)[number])
    ? (options.days as number)
    : 30;
  const timezone = usageTimezone(options.timezone);
  const rows = await q<UsageRow>(
    pool,
    `WITH calls AS (
       SELECT r.owner_id, a.started_at AS at, 'workflow' AS source,
              COALESCE(a.agent_provider, a.metrics->>'provider', r.agent_provider) AS provider,
              NULLIF(s.v->>'model', '') AS model,
              (s.v->'tokens'->>'input')::double precision AS input_tokens,
              (s.v->'tokens'->>'output')::double precision AS output_tokens,
              (s.v->'tokens'->>'cache_read')::double precision AS cache_read_tokens,
              (s.v->'tokens'->>'cache_creation')::double precision AS cache_creation_tokens,
              (s.v->>'reported_cost_usd')::double precision AS reported_cost_usd
         FROM workflow_step_attempts a
         JOIN workflow_runs r ON r.id = a.run_id
         CROSS JOIN LATERAL jsonb_each(a.metrics->'provider_sessions') AS s(k, v)
        WHERE a.started_at > now() - make_interval(days => $1)
          AND jsonb_typeof(a.metrics->'provider_sessions') = 'object'
          AND ($3 OR r.owner_id = $2)
       UNION ALL
       SELECT r.owner_id, a.started_at, 'workflow',
              COALESCE(a.agent_provider, a.metrics->>'provider', r.agent_provider),
              NULLIF(a.metrics->>'model', ''),
              (a.metrics->'tokens'->>'input')::double precision,
              (a.metrics->'tokens'->>'output')::double precision,
              (a.metrics->'tokens'->>'cache_read')::double precision,
              (a.metrics->'tokens'->>'cache_creation')::double precision,
              (a.metrics->>'cost_usd')::double precision
         FROM workflow_step_attempts a
         JOIN workflow_runs r ON r.id = a.run_id
        WHERE a.started_at > now() - make_interval(days => $1)
          AND jsonb_typeof(a.metrics->'provider_sessions') IS DISTINCT FROM 'object'
          AND jsonb_typeof(a.metrics->'tokens') = 'object'
          AND ($3 OR r.owner_id = $2)
       UNION ALL
       SELECT t.owner_id, t.created_at, 'chat', t.provider,
              NULLIF(COALESCE(t.metrics->'provider_models'->>0, t.metrics->>'model', t.model), ''),
              (t.metrics->>'input_tokens')::double precision,
              (t.metrics->>'output_tokens')::double precision,
              (t.metrics->>'cache_read_tokens')::double precision,
              (t.metrics->>'cache_creation_tokens')::double precision,
              (t.metrics->>'cost_usd')::double precision
         FROM chat_turns t
        WHERE t.created_at > now() - make_interval(days => $1)
          AND COALESCE((t.metrics->>'completions')::int, 0) > 0
          AND ($3 OR t.owner_id = $2)
     )
     SELECT c.owner_id, u.username, date_trunc('day', c.at AT TIME ZONE $4) AT TIME ZONE $4 AS bucket,
            c.provider, c.model, c.source, count(*)::int AS invocations,
            sum(c.input_tokens) AS input_tokens, sum(c.output_tokens) AS output_tokens,
            sum(c.cache_read_tokens) AS cache_read_tokens, sum(c.cache_creation_tokens) AS cache_creation_tokens,
            sum(c.reported_cost_usd) AS reported_cost_usd
       FROM calls c LEFT JOIN users u ON u.id = c.owner_id
      WHERE c.owner_id IS NOT NULL
      GROUP BY 1, 2, 3, 4, 5, 6`,
    [days, scope.ownerId, scope.all, timezone],
  );
  const summary = emptyTotals();
  for (const r of rows) add(summary, r);
  const byCost = (a: Totals, b: Totals) =>
    (b.reported_cost_usd ?? 0) - (a.reported_cost_usd ?? 0) ||
    (b.input_tokens ?? 0) + (b.output_tokens ?? 0) - (a.input_tokens ?? 0) - (a.output_tokens ?? 0);
  const limits = await q<{
    user_id: number;
    limit_type: string;
    status: string;
    utilization: number | null;
    resets_at: Date | null;
    observed_at: Date;
  }>(
    pool,
    `SELECT user_id, limit_type, status, utilization, resets_at, observed_at
       FROM claude_rate_limits WHERE user_id = $1 ORDER BY limit_type`,
    [scope.ownerId],
  );
  return {
    filters: { days, timezone, all: scope.all },
    summary,
    trend: rollup(rows, (r) => new Date(r.bucket).toISOString(), "bucket").sort((a, b) =>
      a.bucket.localeCompare(b.bucket),
    ),
    by_model: rollup(
      rows,
      (r) => `${r.provider ?? "unknown"} · ${r.model ?? "default"}`,
      "dimension",
    ).sort(byCost),
    by_source: rollup(rows, (r) => r.source, "dimension").sort(byCost),
    by_user: scope.all
      ? rollup(rows, (r) => r.username ?? `#${r.owner_id}`, "dimension").sort(byCost)
      : [],
    // The caller's own Claude login only: a window that already reset is reported as such by the page, from resets_at.
    limits,
  };
}
