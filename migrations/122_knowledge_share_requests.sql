-- Sharing what an agent learned with the team: the owner of a trusted task-memory item asks, an administrator decides.
-- An approved item becomes shared (owner_id NULL) and keeps its REPOSITORY scope, so it only reaches people, and the
-- agents working for them, who can read that repository.
CREATE TABLE knowledge_share_requests (
  id           BIGSERIAL PRIMARY KEY,
  item_id      BIGINT NOT NULL REFERENCES knowledge_items(id) ON DELETE CASCADE,
  item_key     TEXT NOT NULL,
  repository   TEXT NOT NULL,
  requested_by BIGINT NOT NULL REFERENCES users(id),
  requested_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  note         TEXT NOT NULL DEFAULT '',
  status       TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected')),
  decided_by   BIGINT REFERENCES users(id),
  decided_at   TIMESTAMPTZ,
  comment      TEXT NOT NULL DEFAULT ''
);
CREATE UNIQUE INDEX knowledge_share_requests_pending ON knowledge_share_requests (item_id) WHERE status = 'pending';
CREATE INDEX knowledge_share_requests_status ON knowledge_share_requests (status, id DESC);
