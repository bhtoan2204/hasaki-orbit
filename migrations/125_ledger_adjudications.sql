-- Evidence ledger (src/evidence/ledger.ts): the ledger itself is read from the findings the platform already stores.
-- What a person decides about an entry — "this is a false positive", or taking that back — is kept here, append-only:
-- a decision is evidence too, and is never edited away.
CREATE TABLE ledger_adjudications (
  id         BIGSERIAL PRIMARY KEY,
  entry      TEXT NOT NULL,
  actor_id   BIGINT NOT NULL REFERENCES users(id),
  decision   TEXT NOT NULL CHECK (decision IN ('rejected', 'reinstated')),
  reason     TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX ledger_adjudications_entry ON ledger_adjudications (entry, id DESC);
CREATE TRIGGER ledger_adjudications_append_only
  BEFORE UPDATE OR DELETE ON ledger_adjudications
  FOR EACH ROW EXECUTE FUNCTION audit_log_append_only();
