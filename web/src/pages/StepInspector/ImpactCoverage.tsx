import { Badge } from "../../ui.tsx";
import { useI18n } from "../../i18n/index.tsx";

/** Coverage of a cross-repository impact analysis (src/impact): what was checked, what was not, how links were found. */
export interface ImpactCoverageData {
  repositories: {
    total: number;
    scanned: number;
    stale: string[];
    unavailable: Array<{ repo: string; reason: string }>;
    unsupported: Array<{ repo: string; languages: string[]; reason: string }>;
    partly_read: Array<{ repo: string; unsupported_files: number; languages: string[] }>;
    not_readable: number;
    out_of_scope: number;
  };
  languages: { supported: string[] };
  dependencies: { resolved: number; heuristic: number };
  method: string;
  failed_sources?: number;
  complete: boolean;
}

/** Never reads as "all clear": anything unchecked is listed next to the numbers. */
export function ImpactCoverage({ c }: { c: ImpactCoverageData }) {
  const { t } = useI18n();
  const r = c.repositories;
  const unchecked: Array<[label: string, detail: string]> = [
    ...r.stale.map((repo): [string, string] => [repo, t("ic.stale")]),
    ...r.unavailable.map((u): [string, string] => [u.repo, u.reason]),
    ...r.unsupported.map((u): [string, string] => [
      u.repo,
      `${t("ic.unsupported")}${u.languages.length ? ` (${u.languages.join(", ")})` : ""}`,
    ]),
    ...r.partly_read.map((p): [string, string] => [
      p.repo,
      t("ic.partlyRead", { n: p.unsupported_files, languages: p.languages.join(", ") }),
    ]),
  ];
  const stats: Array<[label: string, value: string | number]> = [
    [t("ic.repositories"), `${r.scanned} / ${r.total}`],
    [t("ic.resolved"), c.dependencies.resolved],
    [t("ic.heuristic"), c.dependencies.heuristic],
    [t("ic.unsupportedRepos"), r.unsupported.length],
  ];
  return (
    <div
      className="card"
      style={{ borderLeft: `4px solid var(${c.complete ? "--st-ok" : "--st-wait"})` }}
    >
      <div className="card-head">
        <h4>{t("ic.title")}</h4>
        <Badge s={c.complete ? "COMPLETED" : "WAITING_INPUT"}>
          {t(c.complete ? "ic.complete" : "ic.partial")}
        </Badge>
      </div>
      <div className="kv small">
        {stats.map(([label, value]) => (
          <span key={label} style={{ display: "contents" }}>
            <span>{label}</span>
            <b>{value}</b>
          </span>
        ))}
      </div>
      {!c.complete && <p className="small">{t("ic.partialNote")}</p>}
      {(r.not_readable > 0 || r.out_of_scope > 0 || !!c.failed_sources) && (
        <p className="small muted">
          {[
            r.not_readable > 0 ? t("ic.notReadable", { n: r.not_readable }) : "",
            r.out_of_scope > 0 ? t("ic.outOfScope", { n: r.out_of_scope }) : "",
            c.failed_sources ? t("ic.failedSources", { n: c.failed_sources }) : "",
          ]
            .filter(Boolean)
            .join(" · ")}
        </p>
      )}
      {unchecked.length > 0 && (
        <div className="table-wrap">
          <table>
            <tbody>
              {unchecked.map(([repo, detail]) => (
                <tr key={`${repo}:${detail}`}>
                  <td className="mono small">{repo}</td>
                  <td className="small">{detail}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <p className="small muted">
        {t("ic.languages", { languages: c.languages.supported.join(", ") })} {t("ic.method")}
      </p>
    </div>
  );
}
