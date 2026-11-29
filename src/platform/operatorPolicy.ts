import { z } from "zod";
import { config } from "../config.ts";

/**
 * Application policy that used to be environment-only and is now owned by administrators on the Settings page:
 * shared results, task-memory aging, retention and the company endpoints. Each group here knows its validation, how
 * to read the startup value (environment / defaults) and how to write a saved value onto `config`. Everything is read
 * from `config` at use, so a save applies to the next run, scan or scheduled pass without a restart.
 * Infrastructure (database, Redis, ports, secrets, isolation switches) is not here and stays in the environment.
 */
const int = (min: number, max: number) => z.number().int().min(min).max(max).optional();
const days = int(1, 3650);
const endpoint = z.union([z.literal(""), z.url({ protocol: /^https?$/ }).max(500)]).optional();

export const PolicyShape = {
  sharedResults: z
    .object({
      prodErrors: z.boolean().optional(),
      codeAssessment: z.boolean().optional(),
      runtimeRcaHours: int(1, 24 * 365),
      bugHuntDays: days,
      codeAssessmentDays: days,
      runningTimeoutMinutes: int(1, 7 * 24 * 60),
      waitTimeoutMs: int(100, 600_000),
      maxAttempts: int(1, 20),
      retryCapMinutes: int(1, 24 * 60),
    })
    .strict()
    .optional(),
  memoryAging: z
    .object({
      enabled: z.boolean().optional(),
      intervalMinutes: int(1, 7 * 24 * 60),
      batchSize: int(1, 5000),
      concurrency: int(1, 32),
      budgetSeconds: int(1, 3600),
      unknownDays: days,
      unapprovedDays: days,
      dormantDays: days,
      disuseDays: days,
      approvedDormantDays: days,
      approvedDisuseDays: days,
      lessonDormantDays: days,
      lessonDisuseDays: days,
      disputedDays: days,
      capPerRepo: int(1, 10_000),
      /** 0 = never hard-delete. */
      purgeDays: int(0, 3650),
    })
    .strict()
    .optional(),
  retention: z
    .object({
      traceMinLevel: z.enum(["DEBUG", "INFO", "WARN", "ERROR"]).optional(),
      traceDebugDays: int(1, 365),
      verificationEvidenceDays: days,
      prodSlowThresholdMs: int(0, 600_000),
    })
    .strict()
    .optional(),
  /** Where the integrations call. A change redirects every user's saved login for that system: confirm-password only. */
  endpoints: z
    .object({
      argocd: endpoint,
      vault: endpoint,
      kafka: endpoint,
      splunk: endpoint,
      hasakiWorkApi: endpoint,
      hasakiWorkWeb: endpoint,
      bitbucketWorkspace: z.string().trim().max(100).optional(),
      productionDomains: z
        .array(
          z
            .string()
            .trim()
            .toLowerCase()
            .regex(/^[a-z0-9]([a-z0-9.-]*[a-z0-9])?$/, "must be a bare domain"),
        )
        .max(50)
        .optional(),
    })
    .strict()
    .optional(),
};

export type PolicyPatch = z.infer<z.ZodObject<typeof PolicyShape>>;

/** Saved keys whose change needs a recent password confirmation (see requireRecentAuth). */
export const SENSITIVE_KEYS = [
  "endpoints",
  "costBudget",
  "routing",
  "enabledProviders",
  "defaultProvider",
  "bitbucketAccess",
  "signozAllowedHosts",
  "gitlabInstances",
  "roles",
] as const;

const AGING_DEFAULTS = {
  intervalMinutes: 60,
  batchSize: 200,
  concurrency: 4,
  budgetSeconds: 60,
  unknownDays: 14,
  unapprovedDays: 30,
  dormantDays: 60,
  disuseDays: 120,
  approvedDormantDays: 120,
  approvedDisuseDays: 240,
  lessonDormantDays: 90,
  lessonDisuseDays: 180,
  disputedDays: 30,
  capPerRepo: 50,
  purgeDays: 90,
} as const;
type AgingKey = keyof typeof AGING_DEFAULTS;
const AGING_KEYS = Object.keys(AGING_DEFAULTS) as AgingKey[];

/** The raw startup values (environment strings, config defaults), kept so a cleared setting returns to them. */
interface Startup {
  sharedResults: typeof config.sharedResults;
  memoryAging: typeof config.memoryAging;
  trace: typeof config.trace;
  evidenceRetentionDays: string | undefined;
  slowThresholdMs: number;
  endpoints: Required<NonNullable<PolicyPatch["endpoints"]>>;
}
let startup: Startup | null = null;

const endpointsNow = (): Startup["endpoints"] => ({
  argocd: config.argocd.baseUrl,
  vault: config.vault.baseUrl,
  kafka: config.kafka.baseUrl,
  splunk: config.splunk.baseUrl,
  hasakiWorkApi: config.hasakiWork.apiUrl,
  hasakiWorkWeb: config.hasakiWork.webUrl,
  bitbucketWorkspace: config.bitbucket.workspace,
  productionDomains: [...config.qcHttp.productionDomains],
});

export function capturePolicyStartup() {
  startup ??= {
    sharedResults: structuredClone(config.sharedResults),
    memoryAging: { ...config.memoryAging },
    trace: { ...config.trace },
    evidenceRetentionDays: config.verification.evidenceRetentionDays,
    slowThresholdMs: config.prodErrors.slowThresholdMs,
    endpoints: endpointsNow(),
  };
  return startup;
}
export function resetPolicyStartupForTests() {
  startup = null;
}

const has = (section: object | undefined, key: string) =>
  !!section && Object.prototype.hasOwnProperty.call(section, key);
const pick = <T>(section: object | undefined, key: string, fallback: T): T =>
  has(section, key) ? (section as Record<string, T>)[key] : fallback;

/** Writes the saved policy onto `config`; a key that is not saved returns to its startup value. */
export function applyPolicy(next: PolicyPatch) {
  const s = capturePolicyStartup();

  const shared = next.sharedResults;
  config.sharedResults = {
    prodErrors: pick(shared, "prodErrors", s.sharedResults.prodErrors),
    codeAssessment: pick(shared, "codeAssessment", s.sharedResults.codeAssessment),
    ttl: {
      runtimeRcaHours: pick(shared, "runtimeRcaHours", s.sharedResults.ttl.runtimeRcaHours),
      bugHuntDays: pick(shared, "bugHuntDays", s.sharedResults.ttl.bugHuntDays),
      codeAssessmentDays: pick(
        shared,
        "codeAssessmentDays",
        s.sharedResults.ttl.codeAssessmentDays,
      ),
    },
    runningTimeoutMinutes: pick(
      shared,
      "runningTimeoutMinutes",
      s.sharedResults.runningTimeoutMinutes,
    ),
    waitTimeoutMs: pick(shared, "waitTimeoutMs", s.sharedResults.waitTimeoutMs),
    maxAttempts: pick(shared, "maxAttempts", s.sharedResults.maxAttempts),
    retryCapMinutes: pick(shared, "retryCapMinutes", s.sharedResults.retryCapMinutes),
  };

  // The aging job reads strings (they were environment variables): saved numbers are written in that form.
  const aging = next.memoryAging;
  config.memoryAging = { ...s.memoryAging };
  if (has(aging, "enabled")) config.memoryAging.enabled = aging!.enabled ? "true" : "false";
  for (const k of AGING_KEYS) if (has(aging, k)) config.memoryAging[k] = String(aging![k]);

  const r = next.retention;
  config.trace = {
    minLevel: pick(r, "traceMinLevel", s.trace.minLevel),
    debugRetentionDays: has(r, "traceDebugDays")
      ? String(r!.traceDebugDays)
      : s.trace.debugRetentionDays,
  };
  config.verification.evidenceRetentionDays = has(r, "verificationEvidenceDays")
    ? String(r!.verificationEvidenceDays)
    : s.evidenceRetentionDays;
  config.prodErrors.slowThresholdMs = pick(r, "prodSlowThresholdMs", s.slowThresholdMs);

  // A blank saved endpoint means "not set here": the startup value applies.
  const e = next.endpoints;
  const url = (key: keyof Startup["endpoints"]) =>
    (pick(e, key, "") as string) || (s.endpoints[key] as string);
  config.argocd.baseUrl = url("argocd");
  config.vault.baseUrl = url("vault");
  config.kafka.baseUrl = url("kafka");
  config.splunk.baseUrl = url("splunk");
  config.hasakiWork.apiUrl = url("hasakiWorkApi");
  config.hasakiWork.webUrl = url("hasakiWorkWeb");
  config.bitbucket.workspace = url("bitbucketWorkspace");
  config.qcHttp.productionDomains = [
    ...pick(e, "productionDomains", s.endpoints.productionDomains),
  ];
}

const numberOr = (raw: string | undefined, fallback: number, min = 1) => {
  const n = Number(raw);
  return raw !== undefined && raw.trim() !== "" && Number.isInteger(n) && n >= min ? n : fallback;
};

/** The values in force right now, in the shape the Settings page edits. */
export function policyView(): Required<PolicyPatch> {
  const shared = config.sharedResults;
  const aging = config.memoryAging;
  const days = Number(config.trace.debugRetentionDays);
  const evidence = Number(config.verification.evidenceRetentionDays);
  const level = String(config.trace.minLevel ?? "").toUpperCase();
  return {
    sharedResults: {
      prodErrors: shared.prodErrors,
      codeAssessment: shared.codeAssessment,
      runtimeRcaHours: shared.ttl.runtimeRcaHours,
      bugHuntDays: shared.ttl.bugHuntDays,
      codeAssessmentDays: shared.ttl.codeAssessmentDays,
      runningTimeoutMinutes: shared.runningTimeoutMinutes,
      waitTimeoutMs: shared.waitTimeoutMs,
      maxAttempts: shared.maxAttempts,
      retryCapMinutes: shared.retryCapMinutes,
    },
    memoryAging: {
      enabled: !["false", "0", "off"].includes((aging.enabled ?? "").trim().toLowerCase()),
      ...(Object.fromEntries(
        AGING_KEYS.map((k) => [
          k,
          numberOr(aging[k], AGING_DEFAULTS[k], k === "purgeDays" ? 0 : 1),
        ]),
      ) as Record<AgingKey, number>),
    },
    retention: {
      traceMinLevel:
        (["DEBUG", "INFO", "WARN", "ERROR"] as const).find((l) => l === level) ?? "INFO",
      traceDebugDays: Number.isFinite(days) && days > 0 ? days : 7,
      verificationEvidenceDays: Number.isFinite(evidence) && evidence > 0 ? evidence : 30,
      prodSlowThresholdMs: config.prodErrors.slowThresholdMs,
    },
    endpoints: endpointsNow(),
  };
}
