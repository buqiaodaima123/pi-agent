import { resolve } from "node:path";
import { loadAppConfig, loadServices } from "../src/config.js";
import { createPool } from "../src/storage/db.js";
import { ingestIncident } from "../src/storage/ingest.js";
import type { IncidentInput } from "../src/domain/incident.js";

try {
  process.loadEnvFile();
} catch {
  /* 使用进程环境变量 */
}

const args = process.argv.slice(2);
function arg(name: string, fallback?: string): string {
  const i = args.indexOf("--" + name);
  if (i >= 0 && args[i + 1] !== undefined) return args[i + 1] as string;
  if (fallback !== undefined) return fallback;
  throw new Error("缺少参数 --" + name);
}

const service = arg("service");
const symptom = arg("symptom", "服务异常");
const since = arg("since", "10m");
const minutes = Number(/^(\d+)m$/.exec(since)?.[1] ?? "10");

const config = loadAppConfig();
const services = loadServices(resolve(process.cwd()));
if (!services.services.some((s) => s.id === service)) throw new Error("未知服务：" + service);

const now = new Date();
const input: IncidentInput = {
  schemaVersion: "1",
  source: "api",
  sourceEventId: "cli-" + now.getTime(),
  environment: "lab",
  service,
  symptom,
  severity: "warning",
  observedAt: now.toISOString(),
  window: { start: new Date(now.getTime() - minutes * 60_000).toISOString(), end: now.toISOString() },
  labels: { cli: "incident:create" },
  traceIds: [],
};

const pool = createPool({ connectionString: config.databaseUrl, maxConnections: 2 });
const result = await ingestIncident(pool, input, {
  method: "agent",
  modelConfig: { provider: config.llm.provider, model: config.llm.modelId || "unset" },
  configHash: "cli",
  promptHash: "cli",
  destinationId: config.feishu.alertChatId,
});
console.log(JSON.stringify({ ok: true, ...result }, null, 2));
await pool.end();
