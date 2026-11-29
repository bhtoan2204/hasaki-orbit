/** A test-failure explanation written by a provider's model (any of them), not by the rules alone. */
export const explainedByAi = (by: string | null | undefined) => !!by && by !== "rules";

/** i18n key of what "no model named" means for a provider; Claude names its model, so it has none. */
export const defaultModelKey = (provider: string) =>
  provider === "claude" ? null : `run.${provider}.defaultModel`;
