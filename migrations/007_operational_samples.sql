CREATE TABLE IF NOT EXISTS operational_samples (
  environment text NOT NULL,
  service text NOT NULL,
  source text NOT NULL CHECK (source IN ('docker_runtime', 'postgres_locks')),
  observed_at timestamptz NOT NULL,
  payload jsonb NOT NULL,
  PRIMARY KEY (environment, service, source, observed_at)
);
