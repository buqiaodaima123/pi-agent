import { readFileSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { createPool } from "../src/storage/db.js";

const rootDir = resolve(process.argv[2] ?? process.cwd());
try {
  process.loadEnvFile();
} catch {
  /* 无 .env 时使用进程环境变量 */
}
const databaseUrl = process.env["DATABASE_URL"];
if (databaseUrl === undefined) {
  console.error("db:migrate 需要 DATABASE_URL");
  process.exit(1);
}

const dir = join(rootDir, "migrations");
const files = readdirSync(dir)
  .filter((name) => /^\d+_.+\.sql$/.test(name))
  .sort();

const pool = createPool({ connectionString: databaseUrl, statementTimeoutMs: 30_000 });
const client = await pool.connect();
try {
  await client.query("BEGIN");
  await client.query(
    "CREATE TABLE IF NOT EXISTS schema_migrations (version text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())",
  );
  const applied = new Set(
    (await client.query<{ version: string }>("SELECT version FROM schema_migrations")).rows.map((row) => row.version),
  );
  let count = 0;
  for (const file of files) {
    if (applied.has(file)) continue;
    const sql = readFileSync(join(dir, file), "utf8");
    await client.query(sql);
    await client.query("INSERT INTO schema_migrations (version) VALUES ($1)", [file]);
    console.log("applied " + file);
    count += 1;
  }
  await client.query("COMMIT");
  console.log("migrations: applied=" + count + " total=" + files.length);
} catch (error) {
  await client.query("ROLLBACK").catch(() => undefined);
  console.error("迁移失败：" + (error as Error).message);
  process.exitCode = 1;
} finally {
  client.release();
  await pool.end();
}
