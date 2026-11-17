import { resolve } from "node:path";
import {
  loadAppConfig,
  loadServices,
  loadTelemetryMapping,
} from "../src/config.js";
import { createPool } from "../src/storage/db.js";
import { ingestIncident } from "../src/storage/ingest.js";
import { claimNextRun } from "../src/queue/claim.js";
import { finishRun } from "../src/storage/finish.js";
import { getDeploymentAt } from "../src/adapters/deployments.js";
import { createBusinessDbPool } from "../src/adapters/business-db.js";
import { defaultRepository } from "../src/adapters/code.js";
import { createToolRegistry } from "../src/tools/registry.js";
import { loadAllEvidence, loadEvidence } from "../src/evidence/store.js";
import { validateDiagnosis, type Diagnosis, type DiagnosisContext } from "../src/domain/diagnosis.js";
import type { IncidentInput } from "../src/domain/incident.js";

/**
 * G2 验收驱动：不用 LLM，直接用只读工具完成一次证据收集 + 诊断校验 + 落库。
 * 目的：证明工具真实连数据源、证据可引用、诊断契约能拦住不合格结论。
 */
try {
  process.loadEnvFile();
} catch {
  /* 使用进程环境变量 */
}

const rootDir = resolve(process.cwd());
const config = loadAppConfig();
const services = loadServices(rootDir);
const mapping = loadTelemetryMapping(rootDir);

const target = process.argv[2] ?? "product-catalog";
const entry = services.services.find((s) => s.id === target);
if (entry === undefined) throw new Error("未知服务：" + target);

const now = new Date();
const start = new Date(now.getTime() - 15 * 60 * 1000);
const window = { start: start.toISOString(), end: now.toISOString() };

const pool = createPool({ connectionString: config.databaseUrl, maxConnections: 4 });

const input: IncidentInput = {
  schemaVersion: "1",
  source: "api",
  sourceEventId: "tools-probe-" + now.getTime(),
  environment: "lab",
  service: target,
  symptom: "商品详情请求失败",
  severity: "critical",
  observedAt: now.toISOString(),
  window,
  labels: { probe: "tools-probe" },
  traceIds: [],
  externalAlert: { fingerprint: "probe-" + now.getTime(), startsAt: start.toISOString(), status: "firing" },
};

const ingested = await ingestIncident(pool, input, {
  method: "agent",
  modelConfig: { provider: "none", model: "no-llm" },
  configHash: "tools-probe",
  promptHash: "tools-probe",
  destinationId: null,
});
if (ingested.runId === null) throw new Error("未创建 run：" + JSON.stringify(ingested));

const claimed = await claimNextRun(pool, { workerId: "tools-probe", leaseSeconds: 60, deadlineSeconds: 180, maxAttempts: 2 });
if (claimed === null) throw new Error("领取任务失败");
console.log("incident=" + ingested.incidentId + " run=" + claimed.runId + " attempt=" + claimed.attemptNumber);

const deployment = await getDeploymentAt(pool, target, window.end);
if (deployment === null) throw new Error("没有部署记录，无法做代码证据");
console.log("deployed sha=" + deployment.sourceSha.slice(0, 8) + " image=" + deployment.imageId.slice(0, 12));

const allowedServices = [target, ...entry.dependencies].slice(0, 10);
const scope = { runId: claimed.runId, attemptId: claimed.attemptId, environment: "lab", allowedServices, window };
const repo = { ...defaultRepository(rootDir), allowedPaths: entry.allowedCodePaths.map((p) => p.replace(/^src\//, "src/")) };
const businessPool = config.sources.businessDbReadonlyUrl === null ? null : createBusinessDbPool(config.sources.businessDbReadonlyUrl);

let submitted: Diagnosis | null = null;
const tools = createToolRegistry({
  pool,
  businessPool,
  mapping,
  repo,
  scope,
  allowedTables: entry.allowedDatabaseTables ?? [],
  urls: { prometheus: config.sources.prometheusUrl, opensearch: config.sources.opensearchUrl, jaeger: config.sources.jaegerUrl },
  buildContext: async (): Promise<DiagnosisContext> => ({
    runId: claimed.runId,
    environment: "lab",
    window,
    allowedServices,
    evidence: await loadAllEvidence(pool, claimed.runId),
  }),
  onSubmitted: (diagnosis) => {
    submitted = diagnosis;
  },
});

async function invoke(name: string, args: Record<string, unknown>): Promise<{ text: string; details: unknown }> {
  const tool = tools.find((t) => t.name === name);
  if (tool === undefined) throw new Error("工具不存在：" + name);
  const result = await tool.execute("probe-" + name, args as never);
  const text = result.content.map((c) => (c.type === "text" ? c.text : "[image]")).join("\n");
  console.log("--- " + name + " ---");
  console.log(text.slice(0, 700));
  return { text, details: result.details };
}

const metric = await invoke("query_metrics", { service: target, metric: "http_error_rate", ...window });
const logs = await invoke("search_logs", { service: target, ...window, text: "get product failed", limit: 20 });
const tracesFound = await invoke("find_traces", { service: target, ...window, limit: 5 });
const deploymentResult = await invoke("get_deployment", { service: target, at: window.end });
const codeSearch = await invoke("search_code", { service: target, revision: deployment.sourceSha, query: "display_name" });
const codeRead = await invoke("read_code", { service: target, revision: deployment.sourceSha, path: "src/product-catalog/main.go", startLine: 277, endLine: 300 });
const dbInspect = await invoke("inspect_database", { service: target, view: "schema", table: "catalog.products" });

function evidenceIdsOf(result: { details: unknown }): string[] {
  const details = result.details as { evidenceIds?: string[] } | null;
  return details?.evidenceIds ?? [];
}
const ids = [...evidenceIdsOf(logs), ...evidenceIdsOf(codeRead), ...evidenceIdsOf(dbInspect), ...evidenceIdsOf(deploymentResult), ...evidenceIdsOf(codeSearch)];
console.log("evidence ids: " + ids.join(","));

const allEvidence = await loadEvidence(pool, claimed.runId, ids);
const byKind = (kind: string) => allEvidence.find((e) => e.kind === kind);
const logEvidence = byKind("log");
const codeEvidence = byKind("code");
const dbEvidence = byKind("database");
if (logEvidence === undefined || codeEvidence === undefined) throw new Error("缺少 log/code 证据");
const diagnosis: Diagnosis = {
  schemaVersion: "1",
  verdict: "diagnosed",
  summary: "product-catalog 部署版本读取 display_name，但数据库缺少该列，导致 GetProduct 失败",
  affectedServices: [target],
  rootCause: {
    service: target,
    mechanism: "schema_code_mismatch",
    explanation: "部署代码 SELECT 使用 COALESCE(p.display_name, p.name)，而 catalog.products 没有 display_name 列",
    evidenceIds: [logEvidence.id, codeEvidence.id],
  },
  findings: allEvidence.map((e) => ({ statement: e.summary, assessment: "observed" as const, evidenceIds: [e.id] })),
  alternatives: [],
  missingEvidence: [],
  nextActions: [{
    action: "核对并执行迁移，或回退到兼容版本",
    rationale: "缺列导致查询失败",
    evidenceIds: [logEvidence.id, ...(dbEvidence === undefined ? [] : [dbEvidence.id])],
    requiresHuman: true,
  }],
};

const validation = validateDiagnosis(diagnosis, { runId: claimed.runId, environment: "lab", window, allowedServices, evidence: allEvidence });
console.log("validation ok=" + validation.ok + (validation.ok ? "" : " issues=" + JSON.stringify(validation.issues)));

await invoke("submit_diagnosis", { draftJson: JSON.stringify(diagnosis) });
if (submitted === null) throw new Error("submit_diagnosis 未登记诊断");

await finishRun(pool, {
  runId: claimed.runId,
  leaseToken: claimed.leaseToken,
  diagnosis: submitted,
  usage: { destinationId: "probe", model: "none" },
  validationVersion: "diagnosis-v1",
});

const finalRow = await pool.query<{ status: string }>("SELECT status FROM analysis_runs WHERE id = $1", [claimed.runId]);
console.log(JSON.stringify({ ok: true, run: claimed.runId, status: finalRow.rows[0]?.status, evidence: ids.length, mechanism: submitted.rootCause?.mechanism }, null, 2));

await pool.end();
if (businessPool !== null) await businessPool.end();
