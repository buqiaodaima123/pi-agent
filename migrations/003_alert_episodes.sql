CREATE TABLE IF NOT EXISTS incident_alerts (
  episode_key text PRIMARY KEY,
  incident_id uuid NOT NULL REFERENCES incidents(id) ON DELETE CASCADE,
  environment text NOT NULL,
  receiver text NOT NULL,
  service text NOT NULL,
  alert_name text NOT NULL,
  group_key text,
  starts_at timestamptz NOT NULL,
  ends_at timestamptz,
  status text NOT NULL CHECK (status IN ('firing', 'resolved')),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS incident_alerts_incident_idx ON incident_alerts (incident_id, status);
CREATE INDEX IF NOT EXISTS incident_alerts_correlate_idx
  ON incident_alerts (environment, receiver, service, starts_at) WHERE status = 'firing';

-- Retain episode identity for alerts accepted before the ledger was introduced.
INSERT INTO incident_alerts (episode_key, incident_id, environment, receiver, service, alert_name, starts_at, ends_at, status)
SELECT DISTINCT ON (legacy.episode_key)
  legacy.episode_key, legacy.id, legacy.environment, split_part(legacy.episode_key, '|', 2), legacy.service,
  COALESCE(legacy.input_json->'labels'->>'alertname', ''), legacy.starts_at, legacy.resolved_at,
  CASE WHEN legacy.external_status = 'resolved' THEN 'resolved' ELSE 'firing' END
FROM (
  SELECT i.*, r.input_json, regexp_replace(i.incident_key, '^[^|]*[|][^|]*[|][^|]*[|]', '') AS episode_key
  FROM incidents i
  LEFT JOIN LATERAL (SELECT input_json FROM analysis_runs WHERE incident_id = i.id ORDER BY sequence LIMIT 1) r ON true
  WHERE i.source = 'alertmanager'
) legacy
ORDER BY legacy.episode_key, (legacy.external_status = 'resolved') DESC, legacy.created_at
ON CONFLICT (episode_key) DO NOTHING;

ALTER TABLE evidence ADD COLUMN IF NOT EXISTS provider_tool_call_id text;
