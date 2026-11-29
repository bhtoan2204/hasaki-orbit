-- When the session's user last proved their password: at sign-in, and again when they confirm it before a sensitive
-- administrative change (endpoints, providers, budgets, rollback). Existing sessions count as confirmed now.
ALTER TABLE sessions ADD COLUMN reauthenticated_at TIMESTAMPTZ NOT NULL DEFAULT now();
