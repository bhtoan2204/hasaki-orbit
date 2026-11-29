import { useState } from "react";
import { GitCompareArrows, Plus, Trash2 } from "lucide-react";
import { api, useApi } from "../api.ts";
import { dialog } from "../dialog/index.ts";
import { act } from "../ui.tsx";
import { useI18n } from "../i18n/index.tsx";
import { ScorecardTable } from "./insights/BehaviourScorecard.tsx";

/** One comparison: the same work item and workflow, one real run per configuration (src/eval/runComparison.ts). */
interface Comparison {
  id: number;
  definition_key: string;
  complete: boolean;
  basis: "comparison";
  runs: Array<{ run_id: number; variant: string; status: string; verdict: string | null }>;
  rows: Parameters<typeof ScorecardTable>[0]["data"]["rows"];
  skill_differences: Array<{ variant: string; only_here: string[] }>;
  limitations: string[];
}
type Variant = { provider: string; model: string; reasoning_effort: string };

const PROVIDERS = ["claude", "codex", "cursor", "copilot"];
const EFFORTS = ["", "low", "medium", "high", "xhigh", "max"];
const blank = (): Variant => ({ provider: "claude", model: "", reasoning_effort: "" });

export function RunComparisons(p: {
  workItemId: number;
  workflows: Array<{ key: string; name: string }>;
  onCreated: () => void;
}) {
  const { t } = useI18n();
  const { data, reload } = useApi<Comparison[]>(`/api/work-items/${p.workItemId}/comparisons`);
  const [open, setOpen] = useState(false);
  const [workflow, setWorkflow] = useState("");
  const [variants, setVariants] = useState<Variant[]>([blank(), blank()]);
  const [start, setStart] = useState(true);
  const set = (i: number, patch: Partial<Variant>) =>
    setVariants(variants.map((v, j) => (j === i ? { ...v, ...patch } : v)));
  const create = async () => {
    // These are real runs: each one spends provider usage and stops at the workflow's own approval gates.
    const ok = await dialog.confirm({
      title: t("cmp.confirmTitle"),
      description: t("cmp.confirmBody", { n: variants.length }),
      confirmLabel: t("cmp.create"),
      cancelLabel: t("common.cancel"),
    });
    if (!ok) return;
    const created = await act(
      () =>
        api(`/api/work-items/${p.workItemId}/comparisons`, {
          workflow,
          start,
          variants: variants.map((v) => ({
            provider: v.provider,
            ...(v.model.trim() ? { model: v.model.trim() } : {}),
            ...(v.reasoning_effort ? { reasoning_effort: v.reasoning_effort } : {}),
          })),
        }),
      t("cmp.created"),
    );
    if (!created) return;
    setOpen(false);
    reload();
    p.onCreated();
  };
  return (
    <section className="wi-section">
      {/* Wraps on a narrow screen: the title and the button do not fit side by side at 320px. */}
      <div className="wi-section-head" style={{ flexWrap: "wrap" }}>
        <GitCompareArrows size={16} strokeWidth={2} />
        <h4 className="grow">{t("cmp.title")}</h4>
        {!open && (
          <button type="button" className="sm ghost" onClick={() => setOpen(true)}>
            <Plus size={14} /> {t("cmp.new")}
          </button>
        )}
      </div>
      <p className="muted small">{t("cmp.subtitle")}</p>
      {open && (
        <div className="card">
          <label className="field">
            <span>{t("cmp.workflow")}</span>
            <select value={workflow} onChange={(e) => setWorkflow(e.target.value)}>
              <option value="">—</option>
              {p.workflows.map((w) => (
                <option key={w.key} value={w.key}>
                  {w.name}
                </option>
              ))}
            </select>
          </label>
          {variants.map((v, i) => (
            <div className="row" key={i}>
              <select
                value={v.provider}
                aria-label={t("cmp.provider")}
                onChange={(e) => set(i, { provider: e.target.value })}
              >
                {PROVIDERS.map((x) => (
                  <option key={x}>{x}</option>
                ))}
              </select>
              <input
                value={v.model}
                placeholder={t("cmp.modelPh")}
                aria-label={t("cmp.model")}
                onChange={(e) => set(i, { model: e.target.value })}
              />
              <select
                value={v.reasoning_effort}
                aria-label={t("cmp.effort")}
                onChange={(e) => set(i, { reasoning_effort: e.target.value })}
              >
                {EFFORTS.map((x) => (
                  <option key={x} value={x}>
                    {x || t("cmp.effortDefault")}
                  </option>
                ))}
              </select>
              <button
                type="button"
                className="sm ghost"
                disabled={variants.length <= 2}
                aria-label={t("common.delete")}
                onClick={() => setVariants(variants.filter((_, j) => j !== i))}
              >
                <Trash2 size={14} />
              </button>
            </div>
          ))}
          <div className="row">
            <button
              type="button"
              className="sm ghost"
              disabled={variants.length >= 5}
              onClick={() => setVariants([...variants, blank()])}
            >
              <Plus size={14} /> {t("cmp.addVariant")}
            </button>
            <label className="small">
              <input type="checkbox" checked={start} onChange={(e) => setStart(e.target.checked)} />{" "}
              {t("cmp.startNow")}
            </label>
            <span className="grow" />
            <button type="button" className="sm" disabled={!workflow} onClick={create}>
              {t("cmp.create")}
            </button>
            <button type="button" className="sm ghost" onClick={() => setOpen(false)}>
              {t("common.cancel")}
            </button>
          </div>
          <p className="muted small">{t("cmp.hint")}</p>
        </div>
      )}
      {(data ?? []).map((c) => (
        <div className="card" key={c.id}>
          <div className="card-head">
            <h4>
              #{c.id} · {c.definition_key}
            </h4>
            <span className="pill">{t(c.complete ? "cmp.complete" : "cmp.running")}</span>
          </div>
          <ul className="small">
            {c.runs.map((r) => (
              <li key={r.run_id}>
                <a href={`#/runs/${r.run_id}`}>{t("common.runN", { id: r.run_id })}</a> ·{" "}
                {r.variant} · {r.status}
                {r.verdict ? ` · ${t(`sc.verdict.${r.verdict}`)}` : ""}
              </li>
            ))}
          </ul>
          <ScorecardTable
            data={{ basis: "comparison", rows: c.rows, limitations: c.limitations }}
          />
          {c.skill_differences.some((d) => d.only_here.length > 0) && (
            <p className="small muted">
              {t("cmp.skillDiff")}{" "}
              {c.skill_differences
                .filter((d) => d.only_here.length)
                .map((d) => `${d.variant.split(" · ")[0]}: ${d.only_here.join(", ")}`)
                .join(" · ")}
            </p>
          )}
        </div>
      ))}
    </section>
  );
}
