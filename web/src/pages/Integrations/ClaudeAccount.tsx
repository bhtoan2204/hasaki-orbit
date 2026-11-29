import { useState } from "react";
import { Bot, KeyRound, LogOut } from "lucide-react";
import { api, useApi } from "../../api.ts";
import { act, ago, Field } from "../../ui.tsx";
import { useI18n } from "../../i18n/index.tsx";
import { Row, Steps } from "./shared.tsx";

export type ClaudeStatus = {
  configured: boolean;
  personal: boolean;
  source: "user" | "shared" | "none";
  shared_allowed: boolean;
  connected_at: string | null;
};

/** The signed-in user's own Claude Code subscription token. The platform never shows it again after saving. */
export function ClaudeAccount(p: { open: boolean; onToggle: (id: string) => void }) {
  const { t } = useI18n();
  const { data: st, reload } = useApi<ClaudeStatus>("/api/integrations/claude");
  const [token, setToken] = useState("");
  const [busy, setBusy] = useState(false);
  const save = async () => {
    setBusy(true);
    const r = await act(
      () => api<ClaudeStatus>("/api/integrations/claude", { token }),
      t("ig.claude.saved"),
    );
    setBusy(false);
    if (r) {
      setToken("");
      reload();
    }
  };
  return (
    <Row
      id="claude"
      icon={Bot}
      title="Claude Code"
      health={!st ? "loading" : st.personal ? "ok" : st.source === "shared" ? "partial" : "off"}
      {...p}
      summary={
        st?.personal
          ? t("ig.claude.summaryOn", { when: ago(st.connected_at) })
          : st?.source === "shared"
            ? t("ig.claude.summaryShared")
            : t("ig.claude.summaryOff")
      }
    >
      <p className="muted small">{t("ig.claude.body")}</p>
      <Steps>
        <li>
          {t("ig.claude.step1")} <code>claude setup-token</code>
        </li>
        <li>{t("ig.claude.step2")}</li>
        <li>{t("ig.claude.step3")}</li>
      </Steps>
      <Field label={t("ig.claude.token")}>
        <input
          type="password"
          autoComplete="off"
          spellCheck={false}
          value={token}
          placeholder={st?.personal ? t("ig.keep") : "sk-ant-oat01-…"}
          onChange={(e) => setToken(e.target.value)}
        />
      </Field>
      <p className="muted small">{t("ig.claude.privacy")}</p>
      <div className="ig-actions">
        <button
          type="button"
          className="sm"
          disabled={busy || !token.trim()}
          aria-describedby={!token.trim() ? "ig-claude-hint" : undefined}
          onClick={save}
        >
          <KeyRound size={14} strokeWidth={2} />
          {busy ? t("ig.checking") : t("ig.save")}
        </button>
        {!token.trim() && (
          <span id="ig-claude-hint" className="muted small">
            {t("hint.fillRequired")}
          </span>
        )}
        {st?.personal && (
          <button
            type="button"
            className="sm ghost"
            onClick={async () =>
              (await act(() => api("/api/integrations/claude/clear", {}), t("ig.removed"))) &&
              (setToken(""), reload())
            }
          >
            <LogOut size={14} strokeWidth={2} />
            {t("ig.removePlatform")}
          </button>
        )}
        <a className="btn ghost sm" href="#/usage">
          {t("ig.claude.usage")}
        </a>
      </div>
    </Row>
  );
}
