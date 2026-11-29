import { adjudicate, ledgerEntry, listLedger } from "../../evidence/ledgerStore.ts";
import { audit, wantsSupport } from "../../authz/access.ts";
import { HttpError } from "../../http/error.ts";
import type { Route } from "./types.ts";

/**
 * Evidence & provenance ledger (src/evidence): every finding agents reported, where it came from and what backs it.
 * A user sees the findings of their own scans and hunts; an administrator sees all with the audited support scope.
 */
export const evidenceRoutes: Route[] = [
  [
    "GET",
    /^\/api\/evidence-ledger$/,
    async (c) => {
      const all = wantsSupport(c.actor, c.url.searchParams.get("scope"));
      if (all) await audit(c.actor.id, "support.list", "evidence-ledger", "*");
      return listLedger(all ? null : c.actor.id, {
        status: c.url.searchParams.get("status"),
        source: c.url.searchParams.get("source"),
        repository: c.url.searchParams.get("repository"),
      });
    },
  ],
  [
    "GET",
    /^\/api\/evidence-ledger\/(code|bug)-(\d+)$/,
    async (c) => {
      const all = wantsSupport(c.actor, c.url.searchParams.get("scope"));
      const id = `${c.p[0]}-${c.p[1]}`;
      if (all) await audit(c.actor.id, "support.access", "evidence-ledger", id);
      return ledgerEntry(id, all ? null : c.actor.id);
    },
  ],
  [
    "POST",
    /^\/api\/evidence-ledger\/(code|bug)-(\d+)\/(reject|reinstate)$/,
    async (c) => {
      if (typeof c.body.reason !== "string") throw new HttpError(400, "reason is required");
      const id = `${c.p[0]}-${c.p[1]}`;
      const entry = await adjudicate(
        id,
        c.actor.id,
        c.p[2] === "reject" ? "rejected" : "reinstated",
        c.body.reason,
      );
      await audit(c.actor.id, `evidence.${c.p[2]}`, "evidence-ledger", id, {
        status: entry.status,
      });
      return entry;
    },
  ],
];
