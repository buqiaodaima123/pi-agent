import { loadAppConfig } from "../src/config.js";
import { createPool } from "../src/storage/db.js";

try {
  process.loadEnvFile();
} catch {
  /* 使用进程环境变量 */
}

const args = process.argv.slice(2);
const i = args.indexOf("--id");
if (i < 0 || args[i + 1] === undefined) {
  console.error("用法: incident:show -- --id <incident-id>");
  process.exit(1);
}
const id = args[i + 1] as string;

const config = loadAppConfig();
const pool = createPool({ connectionString: config.databaseUrl, maxConnections: 2 });

const incident = await pool.query(
  "SELECT id, incident_key, source, service, symptom, severity, external_status, starts_at, created_at FROM incidents WHERE id = $1",
  [id],
);
const runs = await pool.query(
  "SELECT id, sequence, status, attempt_count, started_at, finished_at, error_code, created_at FROM analysis_runs WHERE incident_id = $1 ORDER BY sequence",
  [id],
);
const outbox = await pool.query(
  "SELECT id, kind, status, attempts, last_error FROM notification_outbox WHERE run_id = ANY($1::uuid[]) ORDER BY created_at",
  [runs.rows.map((r) => r.id)],
);
const diagnoses = await pool.query(
  "SELECT run_id, payload FROM diagnoses WHERE run_id = ANY($1::uuid[])",
  [runs.rows.map((r) => r.id)],
);

console.log(JSON.stringify({ incident: incident.rows[0] ?? null, runs: runs.rows, outbox: outbox.rows, diagnoses: diagnoses.rows }, null, 2));
await pool.end();
