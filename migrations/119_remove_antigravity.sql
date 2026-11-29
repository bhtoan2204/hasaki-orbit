-- The Antigravity provider is removed (its CLI cannot run on a per-user login). Records of what ran stay as they
-- are: runs, attempts, sessions and chat turns keep the name, and the provider CHECK constraints still accept it.
-- Only settings that would select it for NEW work are rewritten, so the stricter application schema reads them.

-- Agent configuration document: drop the provider's section; a default that named it falls back to Claude.
UPDATE settings
   SET value = (
         (value::jsonb #- '{providers,antigravity}')
         || CASE WHEN value::jsonb->>'default_provider' = 'antigravity'
                 THEN '{"default_provider": "claude"}'::jsonb ELSE '{}'::jsonb END
       )::text
 WHERE key = 'agent_configuration' AND value LIKE '%antigravity%';

-- Operator settings, current and history (so an earlier version can still be rolled back to): drop the provider's
-- own section and its on/off flag, a default that named it, and its place in the sensitive-work routing list.
CREATE FUNCTION pg_temp.without_antigravity(v jsonb) RETURNS jsonb LANGUAGE sql IMMUTABLE AS $$
  SELECT (
    CASE WHEN v->>'defaultProvider' = 'antigravity' THEN v - 'defaultProvider' ELSE v END
    - 'antigravity'
    #- '{enabledProviders,antigravity}'
  ) || CASE WHEN jsonb_typeof(v #> '{routing,sensitiveProviders}') = 'array'
            THEN jsonb_build_object('routing', (v->'routing') || jsonb_build_object('sensitiveProviders',
                   COALESCE((SELECT jsonb_agg(p) FROM jsonb_array_elements(v #> '{routing,sensitiveProviders}') p
                              WHERE p <> '"antigravity"'::jsonb), '[]'::jsonb)))
            ELSE '{}'::jsonb END
$$;
UPDATE settings SET value = pg_temp.without_antigravity(value::jsonb)::text
 WHERE key = 'operator' AND value LIKE '%antigravity%';
UPDATE settings_versions SET value = pg_temp.without_antigravity(value::jsonb)::text
 WHERE key = 'operator' AND value LIKE '%antigravity%';

-- A chat that had this provider selected goes back to the automatic choice for its next turn.
UPDATE chat_conversations
   SET provider = NULL, model = NULL, reasoning_effort = NULL, provider_strategy = 'auto'
 WHERE provider = 'antigravity';
