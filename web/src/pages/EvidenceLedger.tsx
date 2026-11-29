import { useState } from "react";
import { ScrollText } from "lucide-react";
import { api, useApi } from "../api.ts";
import { act, ago, ErrorBox, Loading, PageHeader } from "../ui.tsx";
import { useI18n } from "../i18n/index.tsx";
import "./EvidenceLedger.css";

/** Evidence & provenance ledger (src/evidence/ledger.ts): what agents reported, and what actually backs it. */
type CheckResult = "passed" | "failed" | "not_checked";
interface Entry {
  id: string;
  source: "code_scan" | "bug_hunt";
  statement: string;
  category: string;
  repository: string;
  commit: string | null;
  file: string;
  line_start: number | null;
  line_end: number | null;
  agent: { provider: string | null; model: string | null } | null;
  verifier: { provider: string | null; model: string | null } | null;
  tool_calls: Array<{ tool: string; calls: number }>;
  confirmation: { kind: string; ref: string; outcome: string } | null;
  confidence: number | null;
  status: "observed" | "reproduced" | "verified" | "rejected" | "inconclusive";
  basis: string;
  checks: Array<{ name: string; result: CheckResult; detail: string }>;
  not_checked: string[];
  run_id: number | null;
  reported_at: string;
  adjudications: Array<{ decision: string; by: string; reason: string; at: string }>;
}
interface Ledger {
  entries: Entry[];
  summary: {
    total: number;
    by_status: Record<Entry["status"], number>;
    not_checked: Record<string, number>;
  };
}

const STATUSES = ["observed", "reproduced", "verified", "rejected", "inconclusive"] as const;
/** "Not checked" has its own mark: it must never look like a pass. */
const MARK: Record<CheckResult, string> = { passed: "✓", failed: "✗", not_checked: "?" };
const TONE: Record<CheckResult, string> = {
  passed: "var(--st-ok)",
  failed: "var(--st-err)",
  not_checked: "var(--st-wait)",
};

export function EvidenceLedgerPage() {
  const { t } = useI18n();
  const [status, setStatus] = useState("");
  const { data, error, loading, reload } = useApi<Ledger>(
    `/api/evidence-ledger${status ? `?status=${status}` : ""}`,
  );
  const [open, setOpen] = useState<string | null>(null);
  return (
    <div>
      <PageHeader icon={ScrollText} title={t("led.title")} subtitle={t("led.subtitle")} />
      {error && <ErrorBox error={error} onRetry={reload} />}
      {loading && !data && <Loading />}
      {data && (
        <>
          <div className="row" role="group" aria-label={t("led.filter")}>
            <button
              type="button"
              className={`sm${status ? " ghost" : ""}`}
              onClick={() => setStatus("")}
            >
              {t("led.all")} · {data.summary.total}
            </button>
            {STATUSES.map((s) => (
              <button
                key={s}
                type="button"
                className={`sm${status === s ? "" : " ghost"}`}
                title={t(`led.statusTip.${s}`)}
                onClick={() => setStatus(s)}
              >
                {t(`led.status.${s}`)} · {data.summary.by_status[s]}
              </button>
            ))}
          </div>
          <p className="muted small">
            {t("led.notCheckedSummary", {
              reproduction: data.summary.not_checked.reproduction ?? 0,
              verification: data.summary.not_checked.independent_verification ?? 0,
              confirmation: data.summary.not_checked.confirmation ?? 0,
            })}
          </p>
          {!data.entries.length ? (
            <p className="muted">{t("led.empty")}</p>
          ) : (
            <div className="table-wrap">
              <table className="led-table">
                <thead>
                  <tr>
                    <th scope="col">{t("led.finding")}</th>
                    <th scope="col">{t("led.where")}</th>
                    <th scope="col">{t("led.statusHead")}</th>
                    <th scope="col">{t("led.checks")}</th>
                    <th scope="col">{t("led.reported")}</th>
                  </tr>
                </thead>
                <tbody>
                  {data.entries.map((e) => (
                    <EntryRows
                      key={e.id}
                      e={e}
                      open={open === e.id}
                      onToggle={() => setOpen(open === e.id ? null : e.id)}
                      onChanged={reload}
                    />
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </>
      )}
    </div>
  );
}

function EntryRows(p: { e: Entry; open: boolean; onToggle: () => void; onChanged: () => void }) {
  const { t } = useI18n();
  const { e } = p;
  const [reason, setReason] = useState("");
  const rejectedByPerson = e.adjudications[0]?.decision === "rejected";
  const decide = async (action: "reject" | "reinstate") => {
    if (
      await act(
        () => api(`/api/evidence-ledger/${e.id}/${action}`, { reason }),
        t(action === "reject" ? "led.rejected" : "led.reinstated"),
      )
    ) {
      setReason("");
      p.onChanged();
    }
  };
  const lines =
    e.line_start == null
      ? ""
      : e.line_end && e.line_end !== e.line_start
        ? `:${e.line_start}-${e.line_end}`
        : `:${e.line_start}`;
  return (
    <>
      <tr className={p.open ? "led-row is-open" : "led-row"}>
        <td>
          <button
            type="button"
            className="link-button led-statement"
            onClick={p.onToggle}
            aria-expanded={p.open}
          >
            {e.statement}
          </button>
          <div className="led-meta">
            {t(`led.source.${e.source}`)} · {e.category.replaceAll("_", " ").toLowerCase()}
          </div>
        </td>
        <td className="led-where">
          <div className="led-file">
            {e.file}
            {lines}
          </div>
          <div className="led-meta">
            {e.repository}
            {e.commit ? ` @ ${e.commit.slice(0, 8)}` : ` (${t("led.noCommit")})`}
          </div>
        </td>
        <td>
          <span className={`led-status is-${e.status}`} title={e.basis}>
            {t(`led.status.${e.status}`)}
          </span>
        </td>
        <td
          className="led-checks"
          aria-label={e.checks.map((c) => `${c.name}: ${c.result}`).join(", ")}
        >
          {e.checks.map((c) => (
            <span
              key={c.name}
              title={`${t(`led.check.${c.name}`)}: ${t(`led.result.${c.result}`)} — ${c.detail}`}
              style={{ color: TONE[c.result] }}
            >
              {MARK[c.result]}
            </span>
          ))}
        </td>
        <td className="led-meta">{t("common.ago", { when: ago(e.reported_at) })}</td>
      </tr>
      {p.open && (
        <tr className="led-detail">
          <td colSpan={5}>
            <p className="led-basis">{e.basis}</p>
            <div className="kv small">
              <span>{t("led.agent")}</span>
              <span>
                {e.agent
                  ? `${e.agent.provider ?? "?"} / ${e.agent.model ?? t("led.defaultModel")}`
                  : "—"}
              </span>
              <span>{t("led.verifier")}</span>
              <span>
                {e.verifier
                  ? `${e.verifier.provider ?? "?"} / ${e.verifier.model ?? t("led.defaultModel")}`
                  : t("led.none")}
              </span>
              <span>{t("led.toolCalls")}</span>
              <span className="mono">
                {e.tool_calls.map((c) => `${c.tool} ×${c.calls}`).join(", ") || t("led.none")}
              </span>
              <span>{t("led.confirmation")}</span>
              <span>
                {e.confirmation
                  ? `${e.confirmation.kind} (${e.confirmation.ref}): ${e.confirmation.outcome}`
                  : t("led.none")}
              </span>
              <span>{t("led.confidence")}</span>
              <span>
                {e.confidence == null ? "—" : `${e.confidence} (${t("led.confidenceNote")})`}
              </span>
              {e.run_id != null && (
                <>
                  <span>{t("led.run")}</span>
                  <a href={`#/runs/${e.run_id}`}>#{e.run_id}</a>
                </>
              )}
            </div>
            <table className="led-checks-table">
              <tbody>
                {e.checks.map((c) => (
                  <tr key={c.name}>
                    <th scope="row" className="small">
                      {t(`led.check.${c.name}`)}
                    </th>
                    <td style={{ color: TONE[c.result] }}>
                      {MARK[c.result]} {t(`led.result.${c.result}`)}
                    </td>
                    <td className="small">{c.detail}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            {e.adjudications.length > 0 && (
              <ul className="led-adjudications">
                {e.adjudications.map((a) => (
                  <li key={a.at + a.decision}>
                    {a.by} · {t(`led.decision.${a.decision}`)} · {a.reason}
                  </li>
                ))}
              </ul>
            )}
            <div className="row led-decide">
              <input
                className="grow"
                value={reason}
                placeholder={t("led.reasonPh")}
                aria-label={t("led.reasonPh")}
                onChange={(ev) => setReason(ev.target.value)}
              />
              <button
                type="button"
                className="sm ghost"
                disabled={reason.trim().length < 5}
                onClick={() => decide(rejectedByPerson ? "reinstate" : "reject")}
              >
                {t(rejectedByPerson ? "led.reinstate" : "led.reject")}
              </button>
            </div>
          </td>
        </tr>
      )}
    </>
  );
}
