CREATE TABLE IF NOT EXISTS investigation_snapshots (
  run_id uuid NOT NULL REFERENCES analysis_runs(id) ON DELETE CASCADE,
  attempt_id uuid NOT NULL REFERENCES run_attempts(id) ON DELETE CASCADE,
  revision integer NOT NULL CHECK (revision > 0),
  change_json jsonb NOT NULL,
  state_json jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (attempt_id, revision)
);

CREATE INDEX IF NOT EXISTS investigation_snapshots_run_idx ON investigation_snapshots (run_id, created_at DESC);
ALTER TABLE evaluation_results ADD COLUMN IF NOT EXISTS expected_service text;
ALTER TABLE evaluation_results ADD COLUMN IF NOT EXISTS actual_service text;
