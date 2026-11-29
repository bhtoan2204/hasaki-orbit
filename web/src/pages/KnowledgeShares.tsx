import { Share2 } from "lucide-react";
import { api, useApi } from "../api.ts";
import { act, ago } from "../ui.tsx";
import { useI18n } from "../i18n/index.tsx";

/** A request to share one learned memory item with the team (src/knowledge/teamShare.ts). */
interface ShareRequest {
  id: number;
  item_key: string;
  repository: string;
  title: string | null;
  content: string | null;
  requested_by: string;
  requested_at: string;
  status: "pending" | "approved" | "rejected";
  decided_by: string | null;
  comment: string;
}

/** On a memory item: offer it to the team, or show where that stands. Nothing is shared without an administrator. */
export function ShareControl(p: {
  itemKey: string;
  shared: boolean;
  trusted: boolean;
  onDone: () => void;
}) {
  const { t } = useI18n();
  const { data, reload } = useApi<ShareRequest[]>(p.shared ? null : "/api/knowledge-shares");
  if (p.shared)
    return (
      <div className="row small">
        <Share2 size={14} aria-hidden /> {t("ks.shared")}
      </div>
    );
  const mine = data?.find((r) => r.item_key === p.itemKey);
  if (mine?.status === "pending") return <div className="row small muted">{t("ks.pending")}</div>;
  return (
    <div className="row">
      <span className="small muted grow">
        {mine?.status === "rejected"
          ? t("ks.rejected", { by: mine.decided_by ?? "", comment: mine.comment || "—" })
          : t(p.trusted ? "ks.hint" : "ks.needTrust")}
      </span>
      <button
        type="button"
        className="sm ghost"
        disabled={!p.trusted}
        onClick={async () => {
          if (await act(() => api(`/api/knowledge/${p.itemKey}/share`, {}), t("ks.requested"))) {
            reload();
            p.onDone();
          }
        }}
      >
        <Share2 size={14} /> {t("ks.request")}
      </button>
    </div>
  );
}

/** Administrators: memory items waiting to be shared with the team. Renders nothing when the queue is empty. */
export function ShareQueue(p: { onDone: () => void }) {
  const { t } = useI18n();
  const { data, reload } = useApi<ShareRequest[]>("/api/knowledge-shares");
  const pending = (data ?? []).filter((r) => r.status === "pending");
  if (!pending.length) return null;
  const decide = async (r: ShareRequest, d: "approve" | "reject") => {
    if (
      await act(
        () => api(`/api/knowledge-shares/${r.id}/${d}`, {}),
        t(d === "approve" ? "ks.approvedToast" : "ks.rejectedToast"),
      )
    ) {
      reload();
      p.onDone();
    }
  };
  return (
    <section className="card" aria-label={t("ks.queueTitle")}>
      <div className="card-head">
        <h4>{t("ks.queueTitle")}</h4>
        <span className="muted small">{t("ks.queueHint")}</span>
      </div>
      <div className="table-wrap">
        <table>
          <tbody>
            {pending.map((r) => (
              <tr key={r.id}>
                <td>
                  <details>
                    <summary>
                      <b>{r.title ?? r.item_key}</b>
                    </summary>
                    <div className="mono small muted">{r.item_key}</div>
                    <pre className="small" style={{ whiteSpace: "pre-wrap" }}>
                      {r.content ?? ""}
                    </pre>
                  </details>
                </td>
                <td className="mono small">{r.repository}</td>
                <td className="small">
                  {r.requested_by} · {t("common.ago", { when: ago(r.requested_at) })}
                </td>
                <td>
                  <div className="row tight">
                    <button type="button" className="sm ok" onClick={() => decide(r, "approve")}>
                      {t("kn.approve")}
                    </button>
                    <button type="button" className="sm ghost" onClick={() => decide(r, "reject")}>
                      {t("kn.reject")}
                    </button>
                  </div>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}
