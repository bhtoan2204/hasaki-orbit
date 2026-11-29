import { api } from "./api.ts";
import { dialog } from "./dialog/index.ts";

/**
 * Runs a sensitive request. When the server wants the password again (HTTP 428), asks for it, confirms it and repeats
 * the request once. Cancelling the prompt rejects with the server's message.
 */
export async function withPasswordConfirmation<T>(
  request: () => Promise<T>,
  t: (key: string) => string,
): Promise<T> {
  try {
    return await request();
  } catch (e) {
    if ((e as { status?: number }).status !== 428) throw e;
    const password = await dialog.prompt({
      title: t("set.confirm.title"),
      description: t("set.confirm.hint"),
      label: t("set.confirm.label"),
      inputType: "password",
      confirmLabel: t("set.confirm.action"),
    });
    if (password == null) throw e;
    await api("/api/account/confirm-password", { password });
    return request();
  }
}
