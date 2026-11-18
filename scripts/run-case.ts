import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { CASES } from "../lab/cases.js";
import { loadAppConfig, loadServices } from "../src/config.js";
import { createPool } from "../src/storage/db.js";
import { ingestIncident } from "../src/storage/ingest.js";
import { claimNextRun } from "../src/queue/claim.js";
import { runSop } from "../bench/methods/sop.js";
import { loadBudgets, loadTelemetryMapping } from "../src/config.js";
import type { IncidentInput } from "../src/domain/incident.js";

/**
 * 跑一个案例：prepare（控制器）→ 建事件（benchmark 来源）→ 等 Agent 结束 → 对比 gold。
 * 用法：npm run case:run -- --case D06
 */
try {
  process.loadEnvFile();
} catch {
  /* 使用进程环境变量 */
}
// 案例运行属于隔离测试进程：开启 benchmark 模式（仅影响 benchmark 来源的事件）
if (CASES[process.argv[process.argv.indexOf("--case") + 1] ?? ""]?.unavailableTools !== undefined) {
  process.env["BENCHMARK_MODE"] = "true";
}

const args = process.argv.slice(2);
const caseId = (args[args.indexOf("--case") + 1] ?? "D06").trim();
const methodIndex = args.indexOf("--method");
const method = methodIndex >= 0 ? (args[methodIndex + 1] ?? "agent") : "agent";
const spec = CASES[caseId];
if (spec === undefined) {
  console.error("未知案例：" + caseId);
  process.exit(1);
}

console.log("== 1/4 准备环境 ==");
const prepared = spawnSync("node", ["--import", "tsx", "lab/controller.ts", "prepare", "--case=" + caseId], { cwd: resolve(process.cwd()), encoding: "utf8", timeout: 600_000 });
process.stdout.write(prepared.stdout ?? "");
process.stderr.write(prepared.stderr ?? "");
if (prepared.status !== 0) {
  console.error("环境准备失败");
  process.exit(1);
}

console.log("== 2/4 创建事件 ==");
const config = loadAppConfig();
const services = loadServices(resolve(process.cwd()));
if (!services.services.some((s) => s.id === spec.service)) throw new Error("未知服务：" + spec.service);
const now = new Date();
const input: IncidentInput = {
  schemaVersion: "1",
  source: "benchmark",
  sourceEventId: "case-" + caseId + "-" + now.getTime(),
  environment: "lab",
  service: spec.service,
  symptom: spec.symptom,
  severity: "warning",
  observedAt: now.toISOString(),
  window: { start: new Date(now.getTime() - (spec.windowMinutes ?? 3) * 60_000).toISOString(), end: now.toISOString() },
  labels: {
    case: caseId,
    benchmark: "true",
    ...(spec.unavailableTools === undefined ? {} : { benchmark_unavailable: spec.unavailableTools.join(",") }),
    ...(method === "no-code" ? { no_code: "true" } : {}),
    ...(caseId === "T11" ? { benchmark_degrade: "timeout" } : {}),
    ...(caseId === "T10" ? { hide_source: "true" } : {}),
  },
  traceIds: [],
};
const pool = createPool({ connectionString: config.databaseUrl, maxConnections: 2 });
// 本地环境偶发 ENOBUFS（Windows 套接字缓冲耗尽）时先热身重试
for (let attempt = 1; attempt <= 5; attempt += 1) {
  try {
    await pool.query("select 1");
    break;
  } catch (error) {
    if (attempt === 5) throw error;
    await new Promise((r) => setTimeout(r, 1_500 * attempt));
  }
}
const ingested = await ingestIncident(pool, input, {
  method,
  modelConfig: { provider: config.llm.provider, model: config.llm.modelId || "unset" },
  configHash: "run-case",
  promptHash: "run-case",
  destinationId: null,
});
if (ingested.runId === null) throw new Error("未创建 run");
console.log("incident=" + ingested.incidentId + " run=" + ingested.runId);

if (method === "sop") {
  console.log("== SOP 基线：固定顺序取证 ==");
  const claimed = await claimNextRun(pool, { workerId: "sop-runner", leaseSeconds: 60, deadlineSeconds: 180, maxAttempts: 2 });
  if (claimed === null) throw new Error("领取任务失败");
  try {
    await runSop(
      { pool, config, services, budgets: loadBudgets(resolve(process.cwd())), mapping: loadTelemetryMapping(resolve(process.cwd())), rootDir: resolve(process.cwd()) },
      claimed,
    );
  } catch (error) {
    await pool.query("UPDATE analysis_runs SET status='failed', finished_at=now(), error_code=$3, lease_token=NULL WHERE id=$1 AND lease_token=$2", [claimed.runId, claimed.leaseToken, (error as Error).message.slice(0, 120)]);
    console.error("SOP 失败：" + (error as Error).message);
  }
}

console.log("== 3/4 等待 Agent 完成 ==");
const deadline = Date.now() + 6 * 60_000;
let status = "queued";
while (Date.now() < deadline) {
  const row = await pool.query<{ status: string; error_code: string | null; usage_json: unknown }>(
    "SELECT status, error_code, usage_json FROM analysis_runs WHERE id = $1",
    [ingested.runId],
  );
  status = row.rows[0]?.status ?? "unknown";
  if (["completed", "failed", "timed_out", "cancelled"].includes(status)) break;
  await new Promise((r) => setTimeout(r, 5_000));
}

const diag = await pool.query<{ payload: { verdict?: string; summary?: string; rootCause?: { mechanism?: string } | null } }>(
  "SELECT payload FROM diagnoses WHERE run_id = $1",
  [ingested.runId],
);
const evidence = await pool.query<{ n: number }>("SELECT count(*)::int AS n FROM evidence WHERE run_id = $1", [ingested.runId]);
const tools = await pool.query<{ name: string; n: number }>("SELECT name, count(*)::int AS n FROM tool_calls WHERE run_id = $1 GROUP BY 1 ORDER BY n DESC", [ingested.runId]);
const runRow = await pool.query<{ usage_json: unknown; error_code: string | null }>("SELECT usage_json, error_code FROM analysis_runs WHERE id = $1", [ingested.runId]);

console.log("== 4/4 结果 ==");
console.log(
  JSON.stringify(
    {
      case: caseId,
      expected: { verdict: spec.goldVerdict, mechanism: spec.goldMechanism ?? null },
      status,
      error: runRow.rows[0]?.error_code ?? null,
      verdict: diag.rows[0]?.payload?.verdict ?? null,
      mechanism: diag.rows[0]?.payload?.rootCause?.mechanism ?? null,
      summary: diag.rows[0]?.payload?.summary ?? null,
      match:
        (diag.rows[0]?.payload?.verdict ?? null) === spec.goldVerdict &&
        (spec.goldMechanism === undefined || (diag.rows[0]?.payload?.rootCause?.mechanism ?? null) === spec.goldMechanism),
      evidence: evidence.rows[0]?.n ?? 0,
      toolCalls: tools.rows,
      usage: runRow.rows[0]?.usage_json ?? null,
    },
    null,
    1,
  ),
);
await pool.end();
