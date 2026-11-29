-- History of the administrator-owned settings rows (settings.key, e.g. 'operator'): every save, restore-defaults and
-- rollback appends the complete value that became current. Append-only: a rollback is a new version with an older
-- version's content, so nothing is ever rewritten. Values hold policy only; credentials live in *_secrets.
CREATE TABLE settings_versions (
  id         BIGSERIAL PRIMARY KEY,
  key        TEXT NOT NULL,
  version    INTEGER NOT NULL,
  value      TEXT NOT NULL,
  action     TEXT NOT NULL CHECK (action IN ('update', 'clear', 'rollback')),
  note       TEXT NOT NULL DEFAULT '',
  actor_id   BIGINT REFERENCES users(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (key, version)
);

-- Every instance applies a saved settings row without a restart: the key is announced on COMMIT.
CREATE FUNCTION notify_settings_changed() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM pg_notify('settings_changed', NEW.key);
  RETURN NULL;
END $$;

CREATE TRIGGER settings_changed AFTER INSERT OR UPDATE ON settings
  FOR EACH ROW EXECUTE FUNCTION notify_settings_changed();
