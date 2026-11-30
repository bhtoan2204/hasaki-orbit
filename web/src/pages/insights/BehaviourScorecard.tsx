import { useState } from "react";
import { Maximize2 } from "lucide-react";
import { Dialog } from "../../Dialog.tsx";
import { useApi } from "../../api.ts";
import { useI18n } from "../../i18n/index.tsx";

/** One rate with its sample: "67% (2/3)", or "—" when it could not be measured. Never a bare percentage. */
interface Rate {
  value: number | null;
  numerator: number;
  denominator: number;
}
interface ScorecardRow {
  variant: string;
  tasks: number;
  task_success_rate: Rate;
  success_basis: "graded" | "completed_and_clean" | "mixed";
  verification_pass_rate: Rate;
  verified_rate: Rate;
  regression_rate: Rate;
  false_positive_rate: Rate;
  tool_efficiency: Rate;
  tool_calls_per_task: number | null;
  cost_per_successful_task: number | null;
  cost_complete: boolean;
  recovery_rate: Rate;
  trajectory_violation_rate: Rate;
}
interface Scorecard {
  basis: "benchmark" | "work_item" | "window" | "comparison";
  rows: ScorecardRow[];
  limitations: string[];
  shared_tasks?: number;
  runs?: number | unknown[];
}

const pct = (r: Rate) =>
  r.value == null ? "—" : `${Math.round(r.value * 1000) / 10}% (${r.numerator}/${r.denominator})`;

export function ScorecardTable({ data }: { data: Scorecard }) {
  const { t } = useI18n();
  if (!data.rows.length) return <p className="muted small">{t("sc.empty")}</p>;
  const columns: Array<[label: string, tip: string, value: (r: ScorecardRow) => string]> = [
    [t("sc.success"), t("sc.successTip"), (r) => pct(r.task_success_rate)],
    [t("sc.verification"), t("sc.verificationTip"), (r) => pct(r.verification_pass_rate)],
    [t("sc.verified"), t("sc.verifiedTip"), (r) => pct(r.verified_rate)],
    [t("sc.regression"), t("sc.regressionTip"), (r) => pct(r.regression_rate)],
    [t("sc.falsePositive"), t("sc.falsePositiveTip"), (r) => pct(r.false_positive_rate)],
    [
      t("sc.toolEfficiency"),
      t("sc.toolEfficiencyTip"),
      (r) =>
        `${pct(r.tool_efficiency)}${r.tool_calls_per_task == null ? "" : ` · ${r.tool_calls_per_task}/task`}`,
    ],
    [
      t("sc.cost"),
      t("sc.costTip"),
      (r) =>
        r.cost_per_successful_task == null
          ? "—"
          : `${r.cost_complete ? "" : "≥ "}$${r.cost_per_successful_task.toFixed(2)}`,
    ],
    [t("sc.recovery"), t("sc.recoveryTip"), (r) => pct(r.recovery_rate)],
    [t("sc.trajectory"), t("sc.trajectoryTip"), (r) => pct(r.trajectory_violation_rate)],
  ];
  return (
    <>
      <div className="table-wrap">
        <table>
          <thead>
            <tr>
              <th scope="col">{t("sc.variant")}</th>
              <th scope="col">{t("sc.tasks")}</th>
              {columns.map(([label, tip]) => (
                <th scope="col" key={label} title={tip}>
                  {label}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {data.rows.map((r) => (
              <tr key={r.variant}>
                <th scope="row" className="small">
                  {r.variant}
                  {r.success_basis !== "graded" && (
                    <div className="muted small">{t(`sc.basis.${r.success_basis}`)}</div>
                  )}
                </th>
                <td>{r.tasks}</td>
                {columns.map(([label, , value]) => (
                  <td key={label} className="mono small">
                    {value(r)}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <ul className="muted small">
        <li>{t(`sc.basisNote.${data.basis}`)}</li>
        {data.limitations.map((l) => (
          <li key={l}>{l}</li>
        ))}
      </ul>
    </>
  );
}

/** Insights: observed runs of a period, or benchmark evaluations side by side (the controlled comparison). */
export function BehaviourScorecard() {
  const { t } = useI18n();
  const [days, setDays] = useState("30");
  const [ids, setIds] = useState("");
  const benchmark = ids
    .split(",")
    .map((x) => x.trim())
    .filter((x) => /^\d+$/.test(x));
  const { data, error } = useApi<Scorecard>(
    benchmark.length
      ? `/api/evaluation-runs/scorecard?ids=${benchmark.join(",")}`
      : `/api/agent-evaluation/scorecard?days=${days}`,
  );
  return (
    <section className="card">
      <div className="card-head">
        <h4>{t("sc.title")}</h4>
        <span className="muted small">{t("sc.subtitle")}</span>
      </div>
      <div className="row">
        <label className="small">
          {t("sc.days")}{" "}
          <select
            value={days}
            onChange={(e) => setDays(e.target.value)}
            disabled={!!benchmark.length}
          >
            {["7", "30", "90"].map((d) => (
              <option key={d} value={d}>
                {d}
              </option>
            ))}
          </select>
        </label>
        <label className="small grow">
          {t("sc.benchmarkIds")}{" "}
          <input
            value={ids}
            placeholder="12, 13, 14"
            onChange={(e) => setIds(e.target.value)}
            style={{ width: 160 }}
          />
        </label>
      </div>
      {error ? (
        <p className="small" role="alert">
          {error}
        </p>
      ) : data ? (
        <ScorecardTable data={data} />
      ) : null}
    </section>
  );
}

interface Trajectory {
  verdict: "clean" | "violations";
  variant: string;
  findings: Array<{
    check: string;
    severity: "violation" | "warning";
    step: string | null;
    detail: string;
  }>;
  checked: {
    coding_steps: number;
    test_steps: number;
    review_steps: number;
    pull_requests: number;
  };
  /** Evidence-only verdict of the change; null when the run changed no code. */
  verification: {
    verdict: "VERIFIED" | "PARTIAL" | "INCONCLUSIVE" | "FAILED";
    reasons: string[];
    missing: string[];
    reproduction: string;
    evidence: Array<{
      source: string;
      kind: string;
      step: string;
      repository: string | null;
      commit: string | null;
      exit_code: number | null;
      detail: string;
    }>;
  } | null;
}

/** On a run: how it got to its result. Shown only when something was checked or found. */
export function TrajectoryCard({ runId, finished }: { runId: number; finished: boolean }) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const { data } = useApi<Trajectory>(finished ? `/api/runs/${runId}/trajectory` : null);
  if (!data) return null;
  const c = data.checked;
  if (!data.findings.length && !c.coding_steps && !c.test_steps && !c.review_steps) return null;
  const v = data.verification;
  const tone =
    v?.verdict === "FAILED" || data.verdict === "violations"
      ? "--st-err"
      : v && v.verdict !== "VERIFIED"
        ? "--st-wait"
        : "--st-ok";
  return (
    <div className="card" style={{ borderLeft: `4px solid var(${tone})` }}>
      <div className="card-head" style={{ margin: 0, flexWrap: "wrap" }}>
        <h4>{t("sc.trajectoryTitle")}</h4>
        {v && <span className="pill">{v.verdict}</span>}
        <span className="pill">{t(`sc.verdict.${data.verdict}`)}</span>
        {data.findings.length > 0 && (
          <span className="muted small">{t("sc.findingsCount", { n: data.findings.length })}</span>
        )}
        <span className="muted small">{data.variant}</span>
        <button type="button" className="sm ghost" onClick={() => setOpen(true)}>
          <Maximize2 size={13} /> {t("sc.details")}
        </button>
      </div>
      {open && (
        <Dialog
          title={t("sc.trajectoryTitle")}
          className="rv-wide-dialog"
          onClose={() => setOpen(false)}
        >
          <p className="small muted">
            {t("sc.checked", {
              coding: c.coding_steps,
              tests: c.test_steps,
              reviews: c.review_steps,
              prs: c.pull_requests,
            })}
          </p>
          {v && (
            <div className="small">
              <b>
                {t("sc.verificationVerdict")}: {v.verdict}
              </b>{" "}
              · {t(`sc.reproduction.${v.reproduction}`)}
              <div className="muted">{v.reasons.join("; ")}</div>
              {v.missing.length > 0 && (
                <>
                  <div>{t("sc.verificationMissing")}</div>
                  <ul>
                    {v.missing.map((m) => (
                      <li key={m}>{m}</li>
                    ))}
                  </ul>
                </>
              )}
              {v.evidence.length > 0 && (
                <details>
                  <summary>{t("sc.verificationEvidence", { n: v.evidence.length })}</summary>
                  <ul className="mono">
                    {v.evidence.map((e) => (
                      <li key={`${e.kind}:${e.step}:${e.repository}`}>
                        [{e.source}] {e.step}
                        {e.repository ? ` · ${e.repository}` : ""}
                        {e.commit ? ` @ ${e.commit.slice(0, 12)}` : ""}: {e.detail}
                      </li>
                    ))}
                  </ul>
                </details>
              )}
            </div>
          )}
          {data.findings.length > 0 && (
            <ul className="small">
              {data.findings.map((f) => (
                <li key={`${f.check}:${f.step}:${f.detail}`}>
                  <b>{t(`sc.check.${f.check}`)}</b>
                  {f.step ? ` · ${f.step}` : ""}: {f.detail}
                  {f.severity === "warning" ? ` (${t("sc.warning")})` : ""}
                </li>
              ))}
            </ul>
          )}
        </Dialog>
      )}
    </div>
  );
}
