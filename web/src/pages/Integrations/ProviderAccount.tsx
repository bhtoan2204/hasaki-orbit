import { useState } from "react";
import { Bot, Info, KeyRound, LogOut, type LucideIcon } from "lucide-react";
import { api, useApi } from "../../api.ts";
import { act, ago, Field } from "../../ui.tsx";
import { useI18n } from "../../i18n/index.tsx";
import { Row, Steps } from "./shared.tsx";

export type ProviderId = "codex" | "cursor" | "copilot";
type Status = { provider: ProviderId; personal: boolean; connected_at: string | null };

const TITLE: Record<ProviderId, string> = {
  codex: "Codex",
  cursor: "Cursor",
  copilot: "GitHub Copilot",
};

/**
 * The signed-in user's own credential for one agent provider. Write-only: after saving it is never shown again.
 * Codex takes the content of auth.json (several lines), the others a single key.
 */
export function ProviderAccount({
  provider,
  icon = Bot,
  ...row
}: {
  provider: ProviderId;
  icon?: LucideIcon;
  open: boolean;
  onToggle: (id: string) => void;
}) {
  const { t } = useI18n();
  const { data, reload } = useApi<Status[]>("/api/integrations/providers");
  const st = data?.find((s) => s.provider === provider);
  const [credential, setCredential] = useState("");
  const [busy, setBusy] = useState(false);
  const save = async () => {
    setBusy(true);
    const r = await act(
      () => api(`/api/integrations/providers/${provider}`, { credential }),
      t("ig.ai.saved", { provider: TITLE[provider] }),
    );
    setBusy(false);
    if (r) {
      setCredential("");
      reload();
    }
  };
  const hintId = `ig-${provider}-hint`;
  return (
    <Row
      id={provider}
      icon={icon}
      title={TITLE[provider]}
      health={!data ? "loading" : st?.personal ? "ok" : "off"}
      {...row}
      summary={
        st?.personal ? t("ig.ai.summaryOn", { when: ago(st.connected_at) }) : t("ig.ai.summaryOff")
      }
    >
      <p className="muted small">{t(`ig.ai.${provider}.body`)}</p>
      <Steps>
        <li>{t(`ig.ai.${provider}.step1`)}</li>
        <li>{t(`ig.ai.${provider}.step2`)}</li>
      </Steps>
      <Field label={t(`ig.ai.${provider}.label`)}>
        {provider === "codex" ? (
          <textarea
            rows={4}
            autoComplete="off"
            spellCheck={false}
            className="mono"
            value={credential}
            placeholder={st?.personal ? t("ig.keep") : '{ "tokens": { … } }'}
            onChange={(e) => setCredential(e.target.value)}
          />
        ) : (
          <input
            type="password"
            autoComplete="off"
            spellCheck={false}
            value={credential}
            placeholder={st?.personal ? t("ig.keep") : t(`ig.ai.${provider}.placeholder`)}
            onChange={(e) => setCredential(e.target.value)}
          />
        )}
      </Field>
      <p className="muted small">{t("ig.ai.privacy")}</p>
      <div className="ig-actions">
        <button
          type="button"
          className="sm"
          disabled={busy || !credential.trim()}
          aria-describedby={!credential.trim() ? hintId : undefined}
          onClick={save}
        >
          <KeyRound size={14} strokeWidth={2} />
          {busy ? t("ig.checking") : t("ig.save")}
        </button>
        {!credential.trim() && (
          <span id={hintId} className="muted small">
            {t("hint.fillRequired")}
          </span>
        )}
        {st?.personal && (
          <button
            type="button"
            className="sm ghost"
            onClick={async () =>
              (await act(
                () => api(`/api/integrations/providers/${provider}/clear`, {}),
                t("ig.removed"),
              )) && (setCredential(""), reload())
            }
          >
            <LogOut size={14} strokeWidth={2} />
            {t("ig.removePlatform")}
          </button>
        )}
      </div>
    </Row>
  );
}

/** Antigravity has no per-user login, so it does not run: said here instead of failing a run without explanation. */
export function AntigravityNotice(row: { open: boolean; onToggle: (id: string) => void }) {
  const { t } = useI18n();
  return (
    <Row
      id="antigravity"
      icon={Info}
      title="Antigravity"
      health="off"
      {...row}
      summary={t("ig.ai.antigravity.summary")}
    >
      <p className="muted small">{t("ig.ai.antigravity.body")}</p>
    </Row>
  );
}
