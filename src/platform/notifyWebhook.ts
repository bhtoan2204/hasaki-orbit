import { config } from "../config.ts";
import { getSharedSecret, putSharedSecret } from "../auth/secrets.ts";
import { settings } from "../db.ts";
import { HttpError } from "../http/error.ts";

/**
 * The chat notification webhook (Slack / Google Chat incoming webhook). Its URL is a credential, so it is stored
 * encrypted in shared_secrets and never returned; NOTIFY_WEBHOOK in the environment is only the value used until an
 * administrator saves one. Other instances pick a change up through the settings_changed notification (REV_KEY).
 */
const KIND = "notify_webhook";
export const NOTIFY_WEBHOOK_REV = "notify_webhook_rev";
let startup: string | null = null;

export async function loadNotifyWebhook() {
  startup ??= config.notifyWebhook ?? "";
  const saved = await getSharedSecret(KIND).catch(() => null);
  config.notifyWebhook = saved || startup;
}

export const notifyWebhookStatus = () => ({ configured: !!config.notifyWebhook });

/** An empty value removes the saved webhook (the environment's, if any, applies again). */
export async function setNotifyWebhook(raw: unknown) {
  const url = String(raw ?? "").trim();
  if (url) {
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      throw new HttpError(400, "Webhook must be a URL");
    }
    if (parsed.protocol !== "https:") throw new HttpError(400, "Webhook must be an https URL");
    if (url.length > 2000) throw new HttpError(400, "Webhook URL is too long");
  }
  await putSharedSecret(KIND, url);
  // The row's value is only a change marker: writing it announces settings_changed to every instance.
  await settings.set(NOTIFY_WEBHOOK_REV, String(Date.now()));
  await loadNotifyWebhook();
  return notifyWebhookStatus();
}
