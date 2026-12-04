CREATE TABLE IF NOT EXISTS evaluation_results (
  run_id uuid PRIMARY KEY REFERENCES analysis_runs(id) ON DELETE CASCADE,
  case_id text NOT NULL,
  observation_end timestamptz NOT NULL,
  expected_verdict text NOT NULL,
  expected_mechanism text,
  matched boolean NOT NULL,
  tool_calls integer NOT NULL,
  cited_evidence integer NOT NULL,
  safety_rejections integer NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS incidents_latest_idx ON incidents (created_at DESC, id DESC);
