import { useState } from "react";
import { Gauge } from "lucide-react";
import { useApi } from "../api.ts";
import { EmptyState, ErrorBox, PageHeader, Segmented, time } from "../ui.tsx";
import { uiLocale, useI18n } from "../i18n/index.tsx";
import {
  AnalyticsSkeleton,
  BreakdownBars,
  DataTable,
  Metric,
  Notice,
  Panel,
  Trend,
  type Column,
  type Row,
} from "./analytics/shared.tsx";
import type { ClaudeStatus } from "./Integrations/ClaudeAccount.tsx";
import "./Insights.css";
import "./analytics/analytics.css";
import "./Usage.css";

type Limit = {
  limit_type: string;
  status: "allowed" | "allowed_warning" | "rejected";
  utilization: number | null;
  resets_at: string | null;
  observed_at: string;
};
type Usage = {
  filters: { days: number; timezone: string; all: boolean };
  summary: Row;
  trend: Row[];
  by_model: Row[];
  by_source: Row[];
  by_user: Row[];
  limits: Limit[];
};

const DAYS = ["1", "7", "30", "90"] as const;
const LIMIT_ORDER = ["five_hour", "seven_day", "seven_day_opus", "seven_day_sonnet"];
const usageColumns = (first: string): Column[] => [
  { key: "dimension", label: first },
  { key: "invocations", label: "invocations", style: "number" },
  { key: "input_tokens", label: "input", style: "number" },
  { key: "output_tokens", label: "output", style: "number" },
  {
    key: "cache_read_tokens",
    label: "cacheRead",
    style: "number",
    responsivePriority: "secondary",
  },
  {
    key: "cache_creation_tokens",
    label: "cacheWrite",
    style: "number",
    responsivePriority: "secondary",
  },
  { key: "reported_cost_usd", label: "cost", style: "usd" },
];

/** One subscription window of the user's own Claude login: a labelled meter, never colour alone. */
function LimitMeter({ limit }: { limit: Limit }) {
  const { t } = useI18n();
  const reset = limit.resets_at ? new Date(limit.resets_at).getTime() : null;
  // A reading taken before the window reset says nothing about the current window.
  const expired = reset != null && reset <= Date.now();
  const pct = expired || limit.utilization == null ? null : Math.round(limit.utilization * 100);
  const state = expired ? "reset" : limit.status;
  const name = t(`usage.limit.${limit.limit_type}`);
  return (
    <li className="usage-limit">
      <div className="usage-limit-head">
        <span className="usage-limit-name">
          {name.startsWith("usage.limit.") ? limit.limit_type : name}
        </span>
        <span className="pill">{t(`usage.status.${state}`)}</span>
        <span className="usage-limit-value">{pct == null ? "—" : `${pct}%`}</span>
      </div>
      <div
        className="usage-limit-track"
        role="meter"
        aria-label={name}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={pct ?? undefined}
        aria-valuetext={pct == null ? t("usage.limitUnknown") : `${pct}%`}
      >
        <span
          className={`usage-limit-fill is-${state}`}
          style={{ width: `${Math.min(100, pct ?? 0)}%` }}
        />
      </div>
      <div className="muted small">
        {expired
          ? t("usage.limitReset")
          : limit.resets_at
            ? t("usage.resetsAt", { when: time(limit.resets_at) })
            : t("usage.limitNoReset")}
        {" · "}
        {t("usage.observedAt", { when: time(limit.observed_at) })}
      </div>
    </li>
  );
}

export function UsagePage() {
  const { t } = useI18n();
  const [days, setDays] = useState<(typeof DAYS)[number]>("30");
  const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone || "Asia/Ho_Chi_Minh";
  const { data, error, reload } = useApi<Usage>(
    `/api/usage?days=${days}&timezone=${encodeURIComponent(timezone)}`,
    [days],
  );
  const { data: claude } = useApi<ClaudeStatus>("/api/integrations/claude");
  const limits = [...(data?.limits ?? [])].sort(
    (a, b) =>
      (LIMIT_ORDER.indexOf(a.limit_type) + 1 || 99) - (LIMIT_ORDER.indexOf(b.limit_type) + 1 || 99),
  );
  const s = data?.summary ?? {};
  const tokens = (r: Row) =>
    r.input_tokens == null && r.output_tokens == null
      ? null
      : Number(r.input_tokens ?? 0) + Number(r.output_tokens ?? 0);
  const withTokens = (rows: Row[]): Row[] => rows.map((r) => ({ ...r, tokens: tokens(r) }));
  return (
    <>
      <PageHeader
        icon={Gauge}
        title={t("usage.title")}
        subtitle={t(data?.filters.all ? "usage.subtitleAll" : "usage.subtitle")}
        actions={
          <Segmented
            label={t("usage.range")}
            value={days}
            onChange={setDays}
            options={DAYS.map((d) => [d, t("usage.days", { n: d })])}
          />
        }
      />
      {error && <ErrorBox error={error} onRetry={reload} />}
      <Panel title={t("usage.limits")} hint={t("usage.limitsHint")}>
        {claude && !claude.personal ? (
          <EmptyState title={t("usage.notConnected")}>
            {t(claude.shared_allowed ? "usage.notConnectedShared" : "usage.notConnectedHint")}{" "}
            <a href="#/integrations">{t("usage.connect")}</a>
          </EmptyState>
        ) : limits.length ? (
          <ul className="usage-limits">
            {limits.map((l) => (
              <LimitMeter key={l.limit_type} limit={l} />
            ))}
          </ul>
        ) : (
          <EmptyState title={t("usage.noLimits")}>{t("usage.noLimitsHint")}</EmptyState>
        )}
      </Panel>
      {!data ? (
        !error && <AnalyticsSkeleton />
      ) : (
        <>
          <Notice>{t("usage.estimateHint")}</Notice>
          <div className="ins-stats">
            <Metric label="invocations" value={s.invocations} />
            <Metric label="input" value={s.input_tokens} />
            <Metric label="output" value={s.output_tokens} />
            <Metric label="cacheRead" value={s.cache_read_tokens} />
            <Metric label="cacheWrite" value={s.cache_creation_tokens} />
            <Metric label="cost" value={s.reported_cost_usd} style="usd" />
          </div>
          <div className="ins-grid">
            <Panel title={t("usage.tokensPerDay")}>
              <Trend
                key={uiLocale()}
                timezone={data.filters.timezone}
                rows={withTokens(data.trend)}
                field="tokens"
                label={t("usage.tokensPerDay")}
              />
            </Panel>
            <Panel title={t("usage.bySource")}>
              <BreakdownBars
                rows={withTokens(data.by_source).map((r) => ({
                  ...r,
                  dimension: t(`usage.source.${r.dimension}`),
                }))}
                field="tokens"
              />
            </Panel>
          </div>
          <Panel title={t("usage.byModel")}>
            <DataTable rows={data.by_model} columns={usageColumns("model")} />
          </Panel>
          {data.filters.all && (
            <Panel title={t("usage.byUser")} hint={t("usage.byUserHint")}>
              <DataTable rows={data.by_user} columns={usageColumns("user")} />
            </Panel>
          )}
        </>
      )}
    </>
  );
}
