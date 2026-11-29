-- Controlled comparison on a real task: the same work item and workflow version run once per configuration
-- (provider / model / effort), each run on a branch of its own so no run builds on another's changes.
CREATE TABLE run_comparisons (
  id             BIGSERIAL PRIMARY KEY,
  owner_id       BIGINT NOT NULL REFERENCES users(id),
  work_item_id   BIGINT NOT NULL REFERENCES work_items(id) ON DELETE CASCADE,
  definition_key TEXT NOT NULL,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX run_comparisons_work_item ON run_comparisons (work_item_id, id DESC);
CREATE TABLE run_comparison_members (
  comparison_id BIGINT NOT NULL REFERENCES run_comparisons(id) ON DELETE CASCADE,
  run_id        BIGINT NOT NULL REFERENCES workflow_runs(id) ON DELETE CASCADE,
  position      INT NOT NULL,
  variant       JSONB NOT NULL,
  PRIMARY KEY (comparison_id, run_id)
);
CREATE INDEX run_comparison_members_run ON run_comparison_members (run_id);
