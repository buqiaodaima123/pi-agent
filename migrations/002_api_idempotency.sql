-- 002_api_idempotency: API 幂等键（规格 §10.2：认证主体 + Idempotency-Key）
CREATE TABLE IF NOT EXISTS api_idempotency (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  subject       text NOT NULL,
  idempotency_key text NOT NULL,
  body_hash     text NOT NULL,
  incident_id   uuid REFERENCES incidents(id) ON DELETE SET NULL,
  run_id        uuid REFERENCES analysis_runs(id) ON DELETE SET NULL,
  created_at    timestamptz NOT NULL DEFAULT now(),
  UNIQUE (subject, idempotency_key)
);
