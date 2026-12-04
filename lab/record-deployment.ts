import pg from "pg";
import { readFileSync } from "node:fs";
import { loadServices } from "../src/config.js";

/**
 * 部署登记（规格 §4.4）：由实验控制器在部署后写入，Agent 只能读。
 * 用法：node --import tsx lab/record-deployment.ts <service> <sha> <image> <dirty:true|false> [configJson]
 */
try {
  process.loadEnvFile();
} catch {
  /* 使用进程环境变量 */
}

const [service, sha, image, dirtyRaw, configRaw] = process.argv.slice(2);
if (service === undefined || sha === undefined || image === undefined) {
  console.error("用法: record-deployment <service> <sha> <image> <dirty> [configJson]");
  process.exit(1);
}
const dirty = dirtyRaw === "true";
const config =
  configRaw === undefined
    ? {}
    : configRaw.startsWith("@")
      ? (JSON.parse(readFileSync(configRaw.slice(1), "utf8")) as Record<string, unknown>)
      : (JSON.parse(configRaw) as Record<string, unknown>);
const allowed = new Set(loadServices(process.cwd()).services.find((entry) => entry.id === service)?.allowedConfigKeys ?? []);
const runtimeConfig = Object.fromEntries(Object.entries(config).filter(([key]) => allowed.has(key)));

const pool = new pg.Pool({ connectionString: process.env["DATABASE_URL"], connectionTimeoutMillis: 5_000 });

async function connectWithRetry(): Promise<import("pg").PoolClient> {
  let lastError: unknown = null;
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    try {
      return await pool.connect();
    } catch (error) {
      lastError = error;
      const code = (error as { code?: string }).code;
      if (code !== "ENOBUFS" && code !== "ECONNRESET" && code !== "ECONNREFUSED") break;
      await new Promise((r) => setTimeout(r, 1_500 * attempt));
    }
  }
  throw lastError instanceof Error ? lastError : new Error(String(lastError));
}

const client = await connectWithRetry();
try {
  await client.query("BEGIN");
  const previous = await client.query<{ id: string }>(
    "SELECT id FROM deployments WHERE service = $1 AND environment = 'lab' AND effective_to IS NULL ORDER BY effective_from DESC LIMIT 1",
    [service],
  );
  const previousId = previous.rows[0]?.id ?? null;
  if (previousId !== null) {
    await client.query("UPDATE deployments SET effective_to = now() WHERE id = $1", [previousId]);
  }
  const inserted = await client.query<{ id: string }>(
    `INSERT INTO deployments
       (environment, service, deployed_at, effective_from, repository, source_sha, dirty, build_context_hash, image_id, configuration_json, previous_id)
     VALUES ('lab', $1, now(), now(), 'otel-demo', $2, $3, $4, $5, $6, $7)
     RETURNING id`,
    [service, sha, dirty, config["buildContextHash"] ?? "unknown", image, JSON.stringify(runtimeConfig), previousId],
  );
  await client.query("COMMIT");
  console.log(JSON.stringify({ ok: true, id: inserted.rows[0]?.id, service, sha, image, previousId }));
} catch (error) {
  await client.query("ROLLBACK").catch(() => undefined);
  console.error("登记失败：" + (error as Error).message);
  process.exitCode = 1;
} finally {
  client.release();
  await pool.end();
}
