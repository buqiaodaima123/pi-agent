import type pg from "pg";

export async function operationalSamples(pool: pg.Pool, environment: string, service: string, source: "docker_runtime" | "postgres_locks",
  window: { start: string; end: string }) {
  const result = await pool.query<{ observed_at: Date; payload: Record<string, unknown> }>(
    `SELECT observed_at,payload FROM operational_samples WHERE environment=$1 AND service=$2 AND source=$3
       AND observed_at BETWEEN $4 AND $5 ORDER BY observed_at DESC LIMIT 121`, [environment, service, source, window.start, window.end]);
  const samples: (Record<string, unknown> & { at: string })[] = result.rows.slice(0, 120).reverse()
    .map((row) => ({ ...row.payload, at: row.observed_at.toISOString() }));
  return { samples,
    truncated: result.rows.length > 120 };
}
