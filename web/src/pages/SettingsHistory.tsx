import { useState } from "react";
import { History, KeyRound, RotateCcw, ScrollText } from "lucide-react";
import { api, useApi } from "../api.ts";
import { dialog } from "../dialog/index.ts";
import { EmptyState, ErrorBox, Field, time, toast } from "../ui.tsx";
import { useI18n } from "../i18n/index.tsx";
import { withPasswordConfirmation } from "../reauth.ts";

type Version = {
  version: number;
  action: "update" | "clear" | "rollback";
  note: string;
  actor: string | null;
  created_at: string;
  changed: string[];
  current: boolean;
};
type AuditRow = {
  id: number;
  action: string;
  resource_type: string;
  resource_id: string;
  detail: unknown;
  created_at: string;
  actor: string | null;
};

/** Saved versions of the operator settings: who, when, which keys; any earlier one can be made current again. */
export function SettingsHistory({
  revision,
  onRolledBack,
}: {
  /** Changes whenever the page saved something, so the list reloads. */
  revision: unknown;
  onRolledBack: (view: unknown) => void;
}) {
  const { t } = useI18n();
  const { data, error, reload } = useApi<Version[]>("/api/settings/operator/history", [revision]);
  const [busy, setBusy] = useState(false);
  const rollback = async (v: Version) => {
    const ok = await dialog.confirm({
      title: t("set.history.rollbackTitle", { n: v.version }),
      description: t("set.history.rollbackHint"),
      confirmLabel: t("set.history.rollback"),
      cancelLabel: t("common.cancel"),
    });
    if (!ok) return;
    setBusy(true);
    try {
      onRolledBack(
        await withPasswordConfirmation(
          () => api("/api/settings/operator/rollback", { version: v.version }),
          t,
        ),
      );
      reload();
    } catch (e) {
      toast(`${t("set.history.rollbackFailed")}: ${(e as Error).message}`);
    } finally {
      setBusy(false);
    }
  };
  return (
    <section id="set-history" className="card set-section">
      <header className="set-section-head">
        <History size={18} aria-hidden />
        <h3>{t("set.history.title")}</h3>
      </header>
      <p className="muted small">{t("set.history.hint")}</p>
      {error && <ErrorBox error={error} onRetry={reload} />}
      {data && !data.length && <EmptyState title={t("set.history.empty")} />}
      {!!data?.length && (
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th scope="col">{t("set.history.version")}</th>
                <th scope="col">{t("set.history.when")}</th>
                <th scope="col">{t("set.history.who")}</th>
                <th scope="col">{t("set.history.action")}</th>
                <th scope="col">{t("set.history.changed")}</th>
                <th scope="col" />
              </tr>
            </thead>
            <tbody>
              {data.map((v) => (
                <tr key={v.version}>
                  <td className="mono">
                    v{v.version}
                    {v.current && <span className="pill">{t("set.history.current")}</span>}
                  </td>
                  <td>{time(v.created_at)}</td>
                  <td>{v.actor ?? "—"}</td>
                  <td>
                    {t(`set.history.action.${v.action}`)}
                    {v.note && <span className="muted small"> · {v.note}</span>}
                  </td>
                  <td className="mono small">{v.changed.join(", ") || "—"}</td>
                  <td>
                    {!v.current && (
                      <button
                        type="button"
                        className="ghost sm"
                        disabled={busy}
                        onClick={() => rollback(v)}
                      >
                        <RotateCcw size={14} aria-hidden /> {t("set.history.rollback")}
                      </button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}

/** The audit trail of administrative changes, newest first. */
export function AuditTrail({ revision }: { revision: unknown }) {
  const { t } = useI18n();
  const [scope, setScope] = useState<"settings" | "all">("settings");
  const { data, error, reload } = useApi<AuditRow[]>(
    `/api/admin/audit?limit=50${scope === "settings" ? "&action=settings." : ""}`,
    [revision, scope],
  );
  return (
    <section id="set-audit" className="card set-section">
      <header className="set-section-head">
        <ScrollText size={18} aria-hidden />
        <h3>{t("set.audit.title")}</h3>
        <span className="grow" />
        <label className="row tight small">
          <input
            type="checkbox"
            checked={scope === "all"}
            onChange={(e) => setScope(e.target.checked ? "all" : "settings")}
          />
          {t("set.audit.all")}
        </label>
      </header>
      {error && <ErrorBox error={error} onRetry={reload} />}
      {data && !data.length && <EmptyState title={t("set.audit.empty")} />}
      {!!data?.length && (
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th scope="col">{t("set.history.when")}</th>
                <th scope="col">{t("set.history.who")}</th>
                <th scope="col">{t("set.history.action")}</th>
                <th scope="col">{t("set.audit.detail")}</th>
              </tr>
            </thead>
            <tbody>
              {data.map((a) => (
                <tr key={a.id}>
                  <td>{time(a.created_at)}</td>
                  <td>{a.actor ?? "—"}</td>
                  <td className="mono small">
                    {a.action}
                    <span className="muted">
                      {" "}
                      {a.resource_type}
                      {a.resource_id ? `:${a.resource_id}` : ""}
                    </span>
                  </td>
                  <td>
                    <details>
                      <summary className="muted small">{t("set.audit.show")}</summary>
                      <pre className="mono small">{JSON.stringify(a.detail, null, 2)}</pre>
                    </details>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}

/** The chat notification webhook: a credential, so it is write-only here (set, replace or remove). */
export function NotifyWebhook() {
  const { t } = useI18n();
  const { data, reload } = useApi<{ configured: boolean }>("/api/settings/notify-webhook");
  const [url, setUrl] = useState("");
  const [busy, setBusy] = useState(false);
  const send = async (value: string) => {
    setBusy(true);
    try {
      await withPasswordConfirmation(() => api("/api/settings/notify-webhook", { url: value }), t);
      setUrl("");
      reload();
      toast(t(value ? "set.webhook.saved" : "set.webhook.removed"), "ok");
    } catch (e) {
      toast((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="set-webhook">
      <Field label={t("set.webhook.label")}>
        <input
          type="password"
          autoComplete="off"
          spellCheck={false}
          value={url}
          placeholder={data?.configured ? t("set.webhook.keep") : "https://hooks…"}
          onChange={(e) => setUrl(e.target.value)}
        />
      </Field>
      <p className="muted small">{t("set.webhook.hint")}</p>
      <div className="row tight">
        <button
          type="button"
          className="sm"
          disabled={busy || !url.trim()}
          onClick={() => send(url.trim())}
        >
          <KeyRound size={14} aria-hidden /> {t("common.save")}
        </button>
        {data?.configured && (
          <button type="button" className="ghost sm" disabled={busy} onClick={() => send("")}>
            {t("set.webhook.remove")}
          </button>
        )}
      </div>
    </div>
  );
}
