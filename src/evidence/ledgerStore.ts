import { one, pool, q } from "../db/pool.ts";
import { HttpError } from "../http/error.ts";
import {
  bugFindingEntry,
  codeFindingEntry,
  LEDGER_STATUSES,
  type BugFindingRow,
  type CodeFindingRow,
  type LedgerEntry,
  type LedgerStatus,
} from "./ledger.ts";

/** Reads the ledger out of the tables that already hold the findings. `ownerId` null = every owner (support view). */
const CODE_SQL = `
  SELECT f.id, f.title, f.kind, f.repo, f.file, f.line, f.code_evidence, f.last_scan_run_id, f.last_seen_at::text AS last_seen_at,
         (SELECT r.source_revisions->f.repo->>'commit' FROM workflow_runs r WHERE r.id = f.last_scan_run_id) AS commit,
         a.id AS attempt_id, a.agent_provider, a.agent_model,
         (SELECT json_agg(json_build_object('tool', t.tool, 'calls', t.n) ORDER BY t.tool)
            FROM (SELECT c.tool, count(*)::int AS n FROM agent_context_tool_calls c
                   WHERE c.id = ANY(ce.ids) GROUP BY c.tool) t) AS tools,
         p.verdict AS proof_verdict, p.run_id AS proof_run_id, p.report->'reproduction'->>'status' AS proof_reproduction
    FROM code_findings f
    LEFT JOIN LATERAL (
      SELECT CASE WHEN jsonb_typeof(f.code_evidence->'calls') = 'array'
                  THEN ARRAY(SELECT jsonb_array_elements_text(f.code_evidence->'calls')::bigint)
                  ELSE '{}'::bigint[] END AS ids) ce ON true
    LEFT JOIN LATERAL (
      SELECT a.id, a.agent_provider, a.agent_model FROM workflow_step_attempts a
       WHERE a.id = COALESCE(
               (SELECT c.attempt_id FROM agent_context_tool_calls c WHERE c.id = ANY(ce.ids) ORDER BY c.id LIMIT 1),
               (SELECT a2.id FROM workflow_step_attempts a2
                 WHERE a2.run_id = f.last_scan_run_id AND a2.status = 'COMPLETED' AND a2.agent_provider IS NOT NULL
                   AND a2.output ? 'findings' ORDER BY a2.id DESC LIMIT 1))) a ON true
    LEFT JOIN LATERAL (
      SELECT fp.verdict, fp.run_id, fp.report FROM fix_proofs fp JOIN workflow_runs r ON r.id = fp.run_id
       WHERE r.definition_key = 'codebase-improvement' AND r.owner_id = f.owner_id
         AND (r.inputs->'finding'->>'fingerprint' = f.fingerprint
              OR EXISTS (SELECT 1 FROM code_finding_sightings s
                          WHERE s.finding_id = f.id AND s.scan_run_id::text = r.inputs->'finding'->>'scan_run_id'
                            AND s.finding_key = r.inputs->'finding'->>'id'))
       ORDER BY fp.id DESC LIMIT 1) p ON true
   WHERE ($1::bigint IS NULL OR f.owner_id = $1) AND ($2::bigint IS NULL OR f.id = $2)
   ORDER BY f.last_seen_at DESC LIMIT 300`;

const BUG_SQL = `
  SELECT b.id, b.finding->>'title' AS title, b.category, b.repository, b.commit, b.file_path, b.line_start, b.line_end,
         b.file_blob, b.bug_verification_status, b.basis,
         CASE WHEN b.finding->>'confidence' ~ '^[0-9]*\\.?[0-9]+$' THEN (b.finding->>'confidence')::float END AS confidence,
         COALESCE(b.finding->'reproduction'->>'outcome', b.finding->'repro'->>'outcome') AS reproduction_outcome,
         h.run_id, b.created_at::text AS created_at,
         ha.agent_provider, ha.agent_model, b.hunter_attempt_id,
         va.agent_provider AS verifier_provider, va.agent_model AS verifier_model, b.verification_attempt_id,
         (SELECT json_agg(json_build_object('tool', t.tool, 'calls', t.n) ORDER BY t.tool)
            FROM (SELECT c.tool, count(*)::int AS n FROM agent_context_tool_calls c
                   WHERE c.attempt_id = b.hunter_attempt_id AND c.status = 'ok' GROUP BY c.tool) t) AS tools
    FROM bug_hunt_findings b
    JOIN bug_hunts h ON h.id = b.hunt_id
    JOIN workflow_runs r ON r.id = h.run_id
    LEFT JOIN workflow_step_attempts ha ON ha.id = b.hunter_attempt_id
    LEFT JOIN workflow_step_attempts va ON va.id = b.verification_attempt_id
   WHERE ($1::bigint IS NULL OR r.owner_id = $1) AND ($2::bigint IS NULL OR b.id = $2)
   ORDER BY b.id DESC LIMIT 300`;

async function adjudicationsOf(entries: string[]) {
  const out = new Map<string, LedgerEntry["adjudications"]>();
  if (!entries.length) return out;
  const rows = await q<{
    entry: string;
    decision: "rejected" | "reinstated";
    by: string;
    reason: string;
    at: string;
  }>(
    pool,
    `SELECT a.entry, a.decision, u.username AS by, a.reason, a.created_at::text AS at
       FROM ledger_adjudications a JOIN users u ON u.id = a.actor_id
      WHERE a.entry = ANY($1) ORDER BY a.id DESC`,
    [entries],
  );
  for (const { entry, ...row } of rows) out.set(entry, [...(out.get(entry) ?? []), row]);
  return out;
}

async function load(ownerId: number | null, only?: { source: "code" | "bug"; id: number }) {
  const [code, bugs] = await Promise.all([
    only?.source === "bug" ? [] : q<CodeFindingRow>(pool, CODE_SQL, [ownerId, only?.id ?? null]),
    only?.source === "code" ? [] : q<BugFindingRow>(pool, BUG_SQL, [ownerId, only?.id ?? null]),
  ]);
  const decided = await adjudicationsOf([
    ...code.map((r) => `code-${r.id}`),
    ...bugs.map((r) => `bug-${r.id}`),
  ]);
  return [
    ...code.map((r) => codeFindingEntry(r, decided.get(`code-${r.id}`) ?? [])),
    ...bugs.map((r) => bugFindingEntry(r, decided.get(`bug-${r.id}`) ?? [])),
  ].sort((a, b) => b.reported_at.localeCompare(a.reported_at));
}

export interface LedgerFilter {
  status?: string | null;
  source?: string | null;
  repository?: string | null;
}

export async function listLedger(ownerId: number | null, filter: LedgerFilter = {}) {
  const all = await load(ownerId);
  const entries = all.filter(
    (e) =>
      (!filter.status || e.status === filter.status) &&
      (!filter.source || e.source === filter.source) &&
      (!filter.repository || e.repository === filter.repository),
  );
  const count = <K extends string>(keys: readonly K[], of: (e: LedgerEntry) => K[]) =>
    Object.fromEntries(keys.map((k) => [k, all.filter((e) => of(e).includes(k)).length])) as Record<
      K,
      number
    >;
  return {
    entries,
    /** Over everything visible, whatever the filter: how much of what agents reported is backed by what. */
    summary: {
      total: all.length,
      by_status: count(LEDGER_STATUSES, (e) => [e.status] as LedgerStatus[]),
      /** Entries with at least one check nobody ran, per check. */
      not_checked: count(
        ["source_revision", "location", "reproduction", "independent_verification", "confirmation"],
        (e) => e.not_checked,
      ),
    },
  };
}

const parseId = (id: string) => {
  const m = /^(code|bug)-(\d+)$/.exec(id);
  if (!m) throw new HttpError(404, "not found");
  return { source: m[1] as "code" | "bug", id: Number(m[2]) };
};

export async function ledgerEntry(id: string, ownerId: number | null): Promise<LedgerEntry> {
  const [entry] = await load(ownerId, parseId(id));
  if (!entry) throw new HttpError(404, "not found");
  return entry;
}

/** A person's decision: false positive, or taking that back. Only the entry's owner decides; history is kept. */
export async function adjudicate(
  id: string,
  actorId: number,
  decision: "rejected" | "reinstated",
  reason: string,
): Promise<LedgerEntry> {
  const entry = await ledgerEntry(id, actorId);
  const why = reason.trim();
  if (why.length < 5)
    throw new HttpError(
      400,
      "say why (at least a few words): the reason is kept with the decision",
    );
  if (decision === "reinstated" && entry.adjudications[0]?.decision !== "rejected")
    throw new HttpError(409, "only an entry a person rejected can be reinstated");
  if (decision === "rejected" && entry.adjudications[0]?.decision === "rejected")
    throw new HttpError(409, "this entry is already rejected");
  await one(
    pool,
    "INSERT INTO ledger_adjudications (entry, actor_id, decision, reason) VALUES ($1, $2, $3, $4) RETURNING id",
    [id, actorId, decision, why.slice(0, 2000)],
  );
  return ledgerEntry(id, actorId);
}
