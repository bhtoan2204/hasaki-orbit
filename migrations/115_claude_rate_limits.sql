-- The last subscription limit state Claude reported for each user's own Claude Code login (rate_limit_event of the
-- Agent SDK): one row per user and window (five_hour, seven_day, ...). Shown on the Usage page; never a bill.
CREATE TABLE claude_rate_limits (
  user_id     BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  limit_type  TEXT NOT NULL,
  status      TEXT NOT NULL CHECK (status IN ('allowed', 'allowed_warning', 'rejected')),
  utilization DOUBLE PRECISION,
  resets_at   TIMESTAMPTZ,
  observed_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, limit_type)
);
