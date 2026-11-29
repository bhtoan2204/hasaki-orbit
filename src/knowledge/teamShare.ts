import { one, pool, q, withTx } from "../db/pool.ts";
import { HttpError } from "../http/error.ts";

/**
 * Sharing learned task memory with the team. What an agent learned in one person's run stays private to that person
 * until they ask to share it and an administrator approves. The approved item becomes shared knowledge and keeps its
 * REPOSITORY scope: knowledge visibility (visibility.ts) then gives it only to users, and to the agents working for
 * them, who can read that repository. Nothing is shared automatically, so one run's wrong conclusion cannot reach
 * everyone's agent unreviewed.
 */
export interface ShareRequest {
  id: number;
  item_key: string;
  repository: string;
  title: string | null;
  /** What would be shared, for the administrator deciding (the item itself is still private to its owner). */
  content: string | null;
  requested_by: string;
  requested_at: string;
  note: string;
  status: "pending" | "approved" | "rejected";
  decided_by: string | null;
  decided_at: string | null;
  comment: string;
}

const SELECT = `SELECT r.id, r.item_key, r.repository, i.title,
                       (SELECT left(v.content, 6000) FROM knowledge_versions v
                         WHERE v.item_id = i.id AND v.version = i.current_version) AS content,
                       u.username AS requested_by, r.requested_at, r.note, r.status,
                       d.username AS decided_by, r.decided_at, r.comment
                  FROM knowledge_share_requests r
                  JOIN users u ON u.id = r.requested_by
                  LEFT JOIN users d ON d.id = r.decided_by
                  LEFT JOIN knowledge_items i ON i.id = r.item_id`;

/** Only the owner's own, enabled, trusted (verified or approved) repository memory can be offered to the team. */
export async function requestShare(key: string, ownerId: number, note = ""): Promise<ShareRequest> {
  const id = await withTx(async (c) => {
    const item = await one<{
      id: number;
      enabled: boolean;
      category: string;
      scope_type: string;
      scope_ref: string | null;
      trust: string | null;
    }>(
      c,
      `SELECT i.id, i.enabled, i.category, i.scope_type, i.scope_ref, v.metadata->'memory'->>'trust' AS trust
         FROM knowledge_items i JOIN knowledge_versions v ON v.item_id = i.id AND v.version = i.current_version
        WHERE i.key = $1 AND i.owner_id = $2 FOR UPDATE OF i`,
      [key, ownerId],
    );
    if (!item) throw new HttpError(404, "not found");
    if (item.category !== "task_memory" || item.scope_type !== "REPOSITORY" || !item.scope_ref)
      throw new HttpError(409, "only task memory of a repository can be shared with the team");
    if (!item.enabled || !["verified", "approved"].includes(String(item.trust)))
      throw new HttpError(409, "approve this memory item yourself before offering it to the team");
    if (await one(c, "SELECT 1 FROM knowledge_items WHERE key = $1 AND owner_id IS NULL", [key]))
      throw new HttpError(409, "the team already has a shared item with this key");
    if (
      await one(
        c,
        "SELECT 1 FROM knowledge_share_requests WHERE item_id = $1 AND status = 'pending'",
        [item.id],
      )
    )
      throw new HttpError(409, "this item is already waiting for an administrator");
    const row = await one<{ id: number }>(
      c,
      `INSERT INTO knowledge_share_requests (item_id, item_key, repository, requested_by, note)
       VALUES ($1, $2, $3, $4, $5) RETURNING id`,
      [item.id, key, item.scope_ref, ownerId, note.slice(0, 1000)],
    );
    return Number(row!.id);
  });
  return (await shareRequest(id))!;
}

export const shareRequest = (id: number) =>
  one<ShareRequest>(pool, `${SELECT} WHERE r.id = $1`, [id]);

/** An administrator sees every request; anyone else their own. Pending first, then the newest decisions. */
export function listShareRequests(viewerId: number, all: boolean) {
  return q<ShareRequest>(
    pool,
    `${SELECT} WHERE ($2::bool OR r.requested_by = $1)
      ORDER BY (r.status = 'pending') DESC, r.id DESC LIMIT 200`,
    [viewerId, all],
  );
}

/** The request of one of the viewer's own items, if any (shown next to the item). */
export const shareRequestForItem = (key: string, ownerId: number) =>
  one<ShareRequest>(
    pool,
    `${SELECT} WHERE r.item_key = $1 AND r.requested_by = $2 ORDER BY r.id DESC LIMIT 1`,
    [key, ownerId],
  );

/** The administrator's decision. Approval hands the item to the team: it stops being the requester's private row. */
export async function decideShare(
  id: number,
  decision: "approve" | "reject",
  adminId: number,
  comment = "",
): Promise<ShareRequest> {
  await withTx(async (c) => {
    const request = await one<{ item_id: number; item_key: string; status: string }>(
      c,
      "SELECT item_id, item_key, status FROM knowledge_share_requests WHERE id = $1 FOR UPDATE",
      [id],
    );
    if (!request) throw new HttpError(404, "not found");
    if (request.status !== "pending") throw new HttpError(409, "this request is already decided");
    if (decision === "approve") {
      const item = await one<{ owner_id: number | null; enabled: boolean }>(
        c,
        "SELECT owner_id, enabled FROM knowledge_items WHERE id = $1 FOR UPDATE",
        [request.item_id],
      );
      if (!item || !item.enabled)
        throw new HttpError(409, "the item is no longer active; reject the request");
      if (
        await one(
          c,
          "SELECT 1 FROM knowledge_items WHERE key = $1 AND owner_id IS NULL AND id <> $2",
          [request.item_key, request.item_id],
        )
      )
        throw new HttpError(409, "the team already has a shared item with this key");
      await q(c, "UPDATE knowledge_items SET owner_id = NULL, updated_at = now() WHERE id = $1", [
        request.item_id,
      ]);
    }
    await q(
      c,
      `UPDATE knowledge_share_requests SET status = $2, decided_by = $3, decided_at = now(), comment = $4 WHERE id = $1`,
      [id, decision === "approve" ? "approved" : "rejected", adminId, comment.slice(0, 1000)],
    );
  });
  return (await shareRequest(id))!;
}
