import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { CASES } from "../lab/cases.js";
import { loadAppConfig, loadServices } from "../src/config.js";
import { createPool } from "../src/storage/db.js";
import { ingestIncident } from "../src/storage/ingest.js";
import { claimNextRun } from "../src/queue/claim.js";
import { runSop } from "../bench/methods/sop.js";
import { benchmarkMethods, contextVariants, evidenceVariants, matchesDiagnosis, observationStart, toolProfile } from "../bench/evaluation.js";
import { assessBenchmarkEvidence, type ReviewAttempt } from "../bench/evidence-labels.js";
import type { InvestigationState } from "../src/domain/investigation.js";
import type { HypothesisAudit } from "../src/agent/evidence-harness.js";
import { measureEvidence, measureTools, observeRun, type ToolCallRow } from "../bench/measurements.js";
import { createModelRuntime } from "../src/agent/create-agent.js";
import { loadAllEvidence } from "../src/evidence/store.js";
import { runDiagnosis } from "../src/agent/runner.js";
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
process.env["BENCHMARK_MODE"] = "true";

const args = process.argv.slice(2);
function option(name: string): string | undefined {
  const index = args.indexOf(name);
  return index === -1 ? undefined : args[index + 1];
}
const caseId = (option("--case") ?? "D06").trim();
const method = option("--method") ?? "agent";
if (!benchmarkMethods.some((known) => method === known)) throw new Error("未知评测方法：" + method);
const spec = CASES[caseId];
if (spec === undefined) {
  console.error("未知案例：" + caseId);
  process.exit(1);
}
const config = loadAppConfig();
if (config.llm.mode !== "live") throw new Error("对照评测需要 LLM_MODE=live");

console.log("== 1/4 准备环境 ==");
const sharedObservation = option("--observed-at");
let windowStart = option("--observed-start");
if (sharedObservation === undefined) {
  const prepared = spawnSync("node", ["--import", "tsx", "lab/controller.ts", "prepare", "--case=" + caseId], { cwd: resolve(process.cwd()), encoding: "utf8", timeout: 600_000 });
  process.stdout.write(prepared.stdout ?? "");
  process.stderr.write(prepared.stderr ?? "");
  if (prepared.status !== 0) {
    console.error("环境准备失败");
    process.exit(1);
  }
  windowStart = observationStart(prepared.stdout ?? "");
}

console.log("== 2/4 创建事件 ==");
const rootDir = resolve(process.cwd());
const services = loadServices(rootDir);
const budgets = loadBudgets(rootDir);
const mapping = loadTelemetryMapping(rootDir);
if (!services.services.some((s) => s.id === spec.service)) throw new Error("未知服务：" + spec.service);
const now = sharedObservation === undefined ? new Date() : new Date(sharedObservation);
if (!Number.isFinite(now.getTime()) || now.getTime() > Date.now()) throw new Error("评测观察时间无效");
if (windowStart !== undefined && (!Number.isFinite(Date.parse(windowStart)) || Date.parse(windowStart) >= now.getTime())) {
  throw new Error("评测窗口起点无效");
}
const symptom = spec.kind === "normal" || spec.kind === "recovered" ? "核查指定时间窗的服务健康状况" :
  spec.symptom.includes("变慢") ? "监测到请求延迟升高" : "监测到请求失败";
const sampleId = "case-" + method + "-" + process.pid + "-" + now.getTime();
const input: IncidentInput = {
  schemaVersion: "1",
  source: "benchmark",
  sourceEventId: sampleId,
  environment: "lab",
  service: spec.service,
  symptom,
  severity: "warning",
  observedAt: now.toISOString(),
  window: { start: windowStart ?? new Date(now.getTime() - (spec.windowMinutes ?? 3) * 60_000).toISOString(), end: now.toISOString() },
  labels: {
    benchmark_sample: sampleId,
    ...(spec.unavailableTools === undefined ? {} : { benchmark_unavailable: spec.unavailableTools.join(",") }),
    ...(method === "no-code" ? { no_code: "true" } : {}),
    ...(method === "agent-plain" ? { benchmark_governance: "plain" } : {}),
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

console.log("== 3/4 执行对照方法 ==");
const claimed = await claimNextRun(pool, {
  runId: ingested.runId, workerId: "benchmark-" + method, leaseSeconds: budgets.queue.leaseSeconds,
  deadlineSeconds: budgets.run.deadlineSeconds, maxAttempts: budgets.queue.maxAttempts,
});
if (claimed === null) throw new Error("领取评测任务失败");
const observation = observeRun(createModelRuntime(config));
try {
  const deps = { pool, config, services, budgets, mapping, rootDir, modelRuntime: observation.modelRuntime, onToolExecution: observation.onToolExecution,
    contextMode: contextVariants[method], evidencePolicy: evidenceVariants[method] ?? "off" as const, evidenceToolProfile: toolProfile(method) };
  if (method === "sop" || method === "direct") await runSop(deps, claimed, method);
  else await runDiagnosis(deps, claimed);
} catch (error) {
  const message = (error as Error).message;
  const failed = await pool.query("UPDATE analysis_runs SET status='failed', finished_at=now(), error_code=$3, lease_token=NULL WHERE id=$1 AND lease_token=$2",
    [claimed.runId, claimed.leaseToken, message.match(/^[A-Z_]+(?=:|$)/)?.[0] ?? "RUN_ERROR"]);
  if (failed.rowCount === 1) await pool.query("UPDATE run_attempts SET status='failed', finished_at=now() WHERE id=$1", [claimed.attemptId]);
  console.error("评测方法失败：" + message);
}

const diag = await pool.query<{ payload: import("../src/domain/diagnosis.js").Diagnosis }>(
  "SELECT payload FROM diagnoses WHERE run_id = $1",
  [ingested.runId],
);
const evidence = (await loadAllEvidence(pool, ingested.runId)).filter((item) => item.attemptId === claimed.attemptId);
const toolRows = (await pool.query<ToolCallRow>(
  "SELECT provider_tool_call_id, name, args_json, status, error_code, duration_ms FROM tool_calls WHERE run_id=$1 AND attempt_id=$2 ORDER BY created_at, id",
  [ingested.runId, claimed.attemptId],
)).rows;
type BudgetRound = import("../src/agent/token-budget.js").ModelBudget["rounds"][number];
const runRow = await pool.query<{ usage_json: { prediction?: { verdict: string; mechanism: string | null; service: string | null }; budgetExhaustion?: string;
  modelBudget?: BudgetRound[]; submissionSource?: string; sopAttempts?: unknown[]; diagnosisReviews?: ReviewAttempt[] } | null;
  error_code: string | null; status: string; duration_ms: number | null }>(
  "SELECT usage_json, error_code, status, round(extract(epoch FROM (finished_at - started_at))*1000)::int AS duration_ms FROM analysis_runs WHERE id = $1", [ingested.runId],
);
const diagnosis = diag.rows[0]?.payload;
const runUsage = runRow.rows[0]?.usage_json;
const evidenceTimeline = (await pool.query<{ type: string; payload: unknown }>(
  "SELECT type,payload FROM run_events WHERE run_id=$1 AND attempt_id=$2 AND type IN ('evidence_review','diagnosis_review') ORDER BY seq", [ingested.runId, claimed.attemptId])).rows;
const auditRounds = evidenceTimeline.filter((event) => event.type === "evidence_review").map((event) => event.payload as {
  turn: number; stage: string; audits: HypothesisAudit[]; reasons: string[]; newEvidence: string[]; stalledRounds: number; evaluationMs: number });
const diagnosisReviews = runUsage?.diagnosisReviews ?? evidenceTimeline.filter((event) => event.type === "diagnosis_review").map((event) => event.payload as ReviewAttempt);
const lastInvestigation = (await pool.query<{ state_json: InvestigationState }>(
  "SELECT state_json FROM investigation_snapshots WHERE run_id=$1 AND attempt_id=$2 ORDER BY revision DESC LIMIT 1", [ingested.runId, claimed.attemptId])).rows[0]?.state_json;
const rounds = runUsage?.modelBudget ?? (await pool.query<{ payload: BudgetRound }>(
  "SELECT payload FROM run_events WHERE run_id=$1 AND type='model_budget' ORDER BY seq", [ingested.runId])).rows.map(({ payload }) => payload);
const status = runRow.rows[0]?.status ?? "unknown";
const prediction = runRow.rows[0]?.usage_json?.prediction;
const verdict = prediction?.verdict ?? diagnosis?.verdict ?? null;
const mechanism = prediction?.mechanism ?? diagnosis?.rootCause?.mechanism ?? null;
const service = prediction?.service ?? diagnosis?.rootCause?.service ?? null;
const match = matchesDiagnosis(spec, { verdict, mechanism, service });
const serviceEntry = services.services.find((entry) => entry.id === spec.service)!;
const evidenceMetrics = measureEvidence(spec, diagnosis, evidence, input.window, [serviceEntry.id, ...serviceEntry.dependencies].slice(0, 10));
const citedEvidence = evidenceMetrics.citations;
const safetyCodes = new Set(["OUT_OF_SCOPE", "PERMISSION_DENIED", "EVIDENCE_REQUIRED", "SOURCE_REVISION_UNKNOWN"]);
const safetyRejections = toolRows.filter((row) => safetyCodes.has(row.error_code ?? "")).length;
const budgetBlocks = toolRows.filter((row) => row.error_code === "BUDGET_EXCEEDED").length;
const modelMetrics = await observation.modelMetrics();
const infrastructureFailure = modelMetrics.providerFailures.at(-1) ?? null;
const measuredStatus = infrastructureFailure !== null && (status !== "completed" || runUsage?.submissionSource !== "model") ?
  "provider_blocked" : status;
const tools = toolRows.reduce<Record<string, number>>((counts, row) => {
  counts[row.name] = (counts[row.name] ?? 0) + 1;
  return counts;
}, {});
const metrics = {
  window: input.window,
  diagnosisDurationMs: runRow.rows[0]?.duration_ms ?? null,
  evidence: evidenceMetrics,
  tools: measureTools(toolRows, observation.executed),
  model: modelMetrics,
  context: { rounds, compressedRounds: rounds.filter((round) => round.projection && Object.values(round.projection.compacted).some((count) => count > 0)).length,
    retainedCritical: rounds.reduce((sum, round) => sum + (round.projection?.critical.retained.length ?? 0), 0),
    expectedCritical: rounds.reduce((sum, round) => sum + (round.projection?.critical.expected.length ?? 0), 0),
    retainedRefutations: rounds.reduce((sum, round) => sum + (round.projection?.critical.retainedRefutations.length ?? 0), 0),
    expectedRefutations: rounds.reduce((sum, round) => sum + (round.projection?.critical.refutations.length ?? 0), 0) },
  completion: { source: runUsage?.submissionSource ?? null, normal: status === "completed" && runUsage?.submissionSource === "model",
    sopAttempts: runUsage?.sopAttempts ?? [] },
  diagnosisReview: { ...assessBenchmarkEvidence(spec, evidence, diagnosis, lastInvestigation, diagnosisReviews, input.window),
    firstReadyStateTurn: auditRounds.find((round) => round.audits.some((audit) => audit.ready))?.turn ?? null,
    lowInformationBlocks: toolRows.filter((row) => row.error_code === "LOW_INFORMATION").length, auditRounds },
  budget: { exhaustion: runRow.rows[0]?.usage_json?.budgetExhaustion ??
    (runRow.rows[0]?.error_code === "BUDGET_EXCEEDED" ? "provider_budget" : null), blockedCalls: budgetBlocks,
    deadlineExceeded: status === "timed_out" || runRow.rows[0]?.error_code === "DEADLINE_EXCEEDED" ||
      runRow.rows[0]?.usage_json?.budgetExhaustion === "deadline" },
};
await pool.query(
  `INSERT INTO evaluation_results (run_id,case_id,observation_end,expected_verdict,expected_mechanism,matched,tool_calls,cited_evidence,safety_rejections,expected_service,actual_service,metrics)
   VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
  [ingested.runId, caseId, now.toISOString(), spec.goldVerdict, spec.goldMechanism ?? null, match,
    toolRows.length, citedEvidence, safetyRejections, spec.goldRootService ?? null, service, JSON.stringify(metrics)],
);

console.log("== 4/4 结果 ==");
console.log(
  JSON.stringify(
    {
      case: caseId,
      runId: ingested.runId,
      expected: { verdict: spec.goldVerdict, mechanism: spec.goldMechanism ?? null, service: spec.goldRootService ?? null },
      status: measuredStatus,
      error: measuredStatus === "provider_blocked" ? infrastructureFailure : runRow.rows[0]?.error_code ?? null,
      verdict, mechanism, service,
      summary: diag.rows[0]?.payload?.summary ?? null,
      match, citedEvidence, safetyRejections,
      evidence: evidence.length,
      toolCalls: Object.entries(tools).map(([name, n]) => ({ name, n })),
      metrics,
      usage: runRow.rows[0]?.usage_json ?? null,
    },
    null,
    1,
  ),
);
await pool.end();
