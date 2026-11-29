-- The one-time "claim" steps of the pre-accounts installation become data, so their code can go.

-- Private rows written before accounts existed have no owner and are hidden from everyone. They were assigned by
-- `admin:bootstrap --claim-legacy`; this does the same once, to the installation's first active administrator.
-- Shared workflow templates and seeded knowledge are other tables and stay shared. A database with no administrator
-- yet (a new installation) has no such rows.
DO $$
DECLARE
  admin BIGINT;
  items INTEGER;
  runs INTEGER;
  inboxed INTEGER;
BEGIN
  SELECT min(id) INTO admin FROM users WHERE role = 'admin' AND active;
  IF admin IS NULL THEN
    RETURN;
  END IF;
  UPDATE work_items SET owner_id = admin WHERE owner_id IS NULL;
  GET DIAGNOSTICS items = ROW_COUNT;
  UPDATE workflow_runs SET owner_id = admin WHERE owner_id IS NULL;
  GET DIAGNOSTICS runs = ROW_COUNT;
  UPDATE inbox SET owner_id = admin WHERE owner_id IS NULL;
  GET DIAGNOSTICS inboxed = ROW_COUNT;
  IF items + runs + inboxed > 0 THEN
    INSERT INTO audit_log (actor_id, action, resource_type, resource_id, detail)
    VALUES (admin, 'legacy.claim', 'user', admin::text,
            jsonb_build_object('work_items', items, 'runs', runs, 'inbox', inboxed, 'source', 'migration 118'));
  END IF;
END $$;

-- Integration logins that an older version kept as plain text in `settings`. They have had no reader since logins
-- became personal (encrypted in user_secrets) and were only waiting for a manual claim; each user connects their own
-- in Integrations. A plain-text credential nothing reads is removed, not kept.
DELETE FROM settings WHERE key IN ('argocd_token', 'splunk_cookie', 'kafka_ui_cookie', 'vault_token');

-- The team-wide Telegram bot of an older version: ignored since every instance has its own bot.
DELETE FROM shared_secrets WHERE kind = 'telegram';
