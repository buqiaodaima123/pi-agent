-- 001_init: 事件/任务/证据/outbox 基础表（对应方案 §10.1）
-- 迁移只允许顺序追加；不在启动时 drop/recreate。

CREATE TABLE IF NOT EXISTS schema_migrations (
  version      text PRIMARY KEY,
  applied_at   timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS ingress_receipts (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  source         text NOT NULL,
  dedupe_key     text NOT NULL,
  episode_key    text NOT NULL,
  payload_hash   text NOT NULL,
  delivery_count integer NOT NULL DEFAULT 1,
  first_seen_at  timestamptz NOT NULL DEFAULT now(),
  last_seen_at   timestamptz NOT NULL DEFAULT now(),
  UNIQUE (source, dedupe_key)
);

CREATE TABLE IF NOT EXISTS incidents (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  incident_key    text NOT NULL UNIQUE,
  source          text NOT NULL,
  environment     text NOT NULL,
  service         text NOT NULL,
  symptom         text NOT NULL,
  severity        text NOT NULL,
  external_status text NOT NULL DEFAULT 'open',
  starts_at       timestamptz NOT NULL,
  resolved_at     timestamptz,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  CHECK (external_status IN ('open', 'resolved'))
);

CREATE TABLE IF NOT EXISTS analysis_runs (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  incident_id         uuid NOT NULL REFERENCES incidents(id) ON DELETE CASCADE,
  sequence            integer NOT NULL,
  reason              text NOT NULL,
  input_json          jsonb NOT NULL,
  frozen_window       tstzrange NOT NULL,
  method              text NOT NULL,
  model_config        jsonb NOT NULL,
  config_hash         text NOT NULL,
  prompt_hash         text NOT NULL,
  status              text NOT NULL DEFAULT 'queued',
  created_at          timestamptz NOT NULL DEFAULT now(),
  started_at          timestamptz,
  deadline_at         timestamptz,
  attempt_count       integer NOT NULL DEFAULT 0,
  lease_token         uuid,
  lease_until         timestamptz,
  cancel_requested_at timestamptz,
  usage_json          jsonb,
  error_code          text,
  finished_at         timestamptz,
  UNIQUE (incident_id, sequence),
  CHECK (status IN ('queued', 'running', 'completed', 'failed', 'timed_out', 'cancelled'))
);

-- 每个事件最多一个 queued/running run（§10.1）
CREATE UNIQUE INDEX IF NOT EXISTS analysis_runs_one_active_per_incident
  ON analysis_runs (incident_id)
  WHERE status IN ('queued', 'running');

CREATE INDEX IF NOT EXISTS analysis_runs_claim_idx
  ON analysis_runs (status, created_at)
  WHERE status IN ('queued', 'running');

CREATE TABLE IF NOT EXISTS run_attempts (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  run_id         uuid NOT NULL REFERENCES analysis_runs(id) ON DELETE CASCADE,
  attempt_number integer NOT NULL,
  worker_id      text NOT NULL,
  lease_token    uuid NOT NULL,
  started_at     timestamptz NOT NULL DEFAULT now(),
  finished_at    timestamptz,
  status         text NOT NULL DEFAULT 'running',
  UNIQUE (run_id, attempt_number),
  CHECK (status IN ('running', 'completed', 'failed', 'timed_out', 'cancelled'))
);

CREATE TABLE IF NOT EXISTS run_events (
  run_id     uuid NOT NULL REFERENCES analysis_runs(id) ON DELETE CASCADE,
  seq        bigint NOT NULL,
  attempt_id uuid REFERENCES run_attempts(id) ON DELETE SET NULL,
  type       text NOT NULL,
  payload    jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (run_id, seq)
);

CREATE TABLE IF NOT EXISTS tool_calls (
  id                    uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  run_id                uuid NOT NULL REFERENCES analysis_runs(id) ON DELETE CASCADE,
  attempt_id            uuid REFERENCES run_attempts(id) ON DELETE SET NULL,
  provider_tool_call_id text NOT NULL,
  name                  text NOT NULL,
  args_json             jsonb NOT NULL,
  status                text NOT NULL,
  duration_ms           integer,
  result_bytes          integer,
  error_code            text,
  cache_hit             boolean NOT NULL DEFAULT false,
  created_at            timestamptz NOT NULL DEFAULT now(),
  UNIQUE (run_id, provider_tool_call_id),
  CHECK (status IN ('ok', 'empty', 'partial', 'error'))
);

CREATE TABLE IF NOT EXISTS evidence (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  run_id         uuid NOT NULL REFERENCES analysis_runs(id) ON DELETE CASCADE,
  attempt_id     uuid REFERENCES run_attempts(id) ON DELETE SET NULL,
  tool_call_id   uuid REFERENCES tool_calls(id) ON DELETE SET NULL,
  tool           text NOT NULL,
  kind           text NOT NULL,
  service        text NOT NULL,
  environment    text NOT NULL,
  observed_at    timestamptz NOT NULL,
  collected_at   timestamptz NOT NULL DEFAULT now(),
  temporal_scope text NOT NULL,
  window_start   timestamptz,
  window_end     timestamptz,
  source_backend text NOT NULL,
  query_hash     text NOT NULL,
  revision       text,
  summary        text NOT NULL,
  facts          jsonb NOT NULL,
  raw_ref        text NOT NULL,
  content_hash   text NOT NULL,
  truncated      boolean NOT NULL DEFAULT false,
  CHECK (kind IN ('metric', 'log', 'trace', 'deployment', 'code', 'database')),
  CHECK (temporal_scope IN ('incident_window', 'current_only'))
);

CREATE INDEX IF NOT EXISTS evidence_run_kind_idx ON evidence (run_id, kind, collected_at);

CREATE TABLE IF NOT EXISTS diagnoses (
  run_id             uuid PRIMARY KEY REFERENCES analysis_runs(id) ON DELETE CASCADE,
  schema_version     text NOT NULL,
  payload            jsonb NOT NULL,
  validation_version text NOT NULL,
  created_at         timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS notification_outbox (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  run_id            uuid NOT NULL REFERENCES analysis_runs(id) ON DELETE CASCADE,
  kind              text NOT NULL,
  destination_id    text NOT NULL,
  payload           jsonb NOT NULL,
  status            text NOT NULL DEFAULT 'pending',
  attempts          integer NOT NULL DEFAULT 0,
  next_attempt_at   timestamptz NOT NULL DEFAULT now(),
  lease_until       timestamptz,
  remote_message_id text,
  last_error        text,
  created_at        timestamptz NOT NULL DEFAULT now(),
  UNIQUE (run_id, kind, destination_id),
  CHECK (kind IN ('accepted', 'final')),
  CHECK (status IN ('pending', 'sending', 'sent', 'failed', 'skipped'))
);

CREATE INDEX IF NOT EXISTS notification_outbox_due_idx
  ON notification_outbox (status, next_attempt_at);

CREATE TABLE IF NOT EXISTS deployments (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  environment        text NOT NULL,
  service            text NOT NULL,
  deployed_at        timestamptz NOT NULL,
  effective_from     timestamptz NOT NULL,
  effective_to       timestamptz,
  repository         text NOT NULL,
  source_sha         text NOT NULL,
  dirty              boolean NOT NULL DEFAULT false,
  build_context_hash text NOT NULL,
  image_id           text NOT NULL,
  configuration_json jsonb NOT NULL DEFAULT '{}'::jsonb,
  previous_id        uuid REFERENCES deployments(id) ON DELETE SET NULL
);

CREATE INDEX IF NOT EXISTS deployments_service_time_idx ON deployments (service, effective_from);

CREATE TABLE IF NOT EXISTS runtime_snapshots (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  service         text NOT NULL,
  environment     text NOT NULL,
  observed_at     timestamptz NOT NULL,
  container_state text NOT NULL,
  health          text,
  image_id        text,
  source          text NOT NULL
);

CREATE INDEX IF NOT EXISTS runtime_snapshots_service_idx ON runtime_snapshots (service, observed_at);
