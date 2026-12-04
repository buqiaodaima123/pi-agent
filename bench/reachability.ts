import { execFile } from "node:child_process";
import { appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { promisify } from "node:util";
import { CASES } from "../lab/cases.js";
import { startOperationalSampler } from "../lab/operational-sampler.js";
import { createBusinessDbPool } from "../src/adapters/business-db.js";
import { defaultRepository } from "../src/adapters/code.js";
import { loadAppConfig, loadBudgets, loadServices, loadTelemetryMapping } from "../src/config.js";
import { compatibleEvidencePairs, reviewRootCause } from "../src/domain/diagnosis.js";
import { logSignalText, type Evidence } from "../src/domain/evidence.js";
import type { InvestigationState } from "../src/domain/investigation.js";
import { loadEvidence } from "../src/evidence/store.js";
import { claimNextRun } from "../src/queue/claim.js";
import { createPool, withTransaction } from "../src/storage/db.js";
import { ingestIncident } from "../src/storage/ingest.js";
import type { ToolReply } from "../src/tools/contracts.js";
import { createToolRegistry } from "../src/tools/registry.js";
import { observationStart } from "./evaluation.js";
import { labelEvidence } from "./evidence-labels.js";

// Exercise the production tool contracts without a model. Fixture expectations stay within this entry point.
try { process.loadEnvFile(); } catch { /* shell environment */ }
const ids = (process.argv.find((arg) => arg.startsWith("--cases="))?.slice(8) ?? "T01,T03,T04,T05").split(",");
if (ids.some((id) => !["T01", "T03", "T04", "T05"].includes(id))) throw new Error("Unsupported reachability case");
const root = process.cwd();
const config = loadAppConfig();
const services = loadServices(root);
const budgets = loadBudgets(root);
const mapping = loadTelemetryMapping(root);
const pool = createPool({ connectionString: config.databaseUrl, maxConnections: 4 });
const business = config.sources.businessDbReadonlyUrl === null ? null : createBusinessDbPool(config.sources.businessDbReadonlyUrl);
const runNode = promisify(execFile);
const stamp = new Date().toISOString().replace(/[:.]/g, "-");
const directory = join(root, "bench/results/reachability");
mkdirSync(directory, { recursive: true });
const output = join(directory, stamp + ".jsonl");
const emit = (record: object) => appendFileSync(output, JSON.stringify(record) + "\n");
const controller = (id: string, action: string) => runNode(process.execPath,
  ["--import", "tsx", "lab/controller.ts", action, "--case=" + id, "--ensure-telemetry"], { cwd: root, timeout: 600_000 });

type Facts = { traceId?: string; traces?: { traceId: string; durationMs: number }[];
  spans?: { service: string; operation: string; spanKind?: string; durationMs: number; spanId: string; statusCode?: string;
    dbRelation?: string; dbLockSignal?: string; error?: boolean }[];
  verifiedSpanTiming?: { spanId: string; selfTimeMs: number }[];
  linkedServiceCalls?: { service: string; operation: string; error: boolean; durationMs: number }[];
  hits?: { body?: string; traceId?: string; attributes?: { error?: unknown } }[];
  samples?: { at: string; instances?: unknown[] }[]; rows?: unknown[];
  metric?: string; operation?: string; requestCount?: number; max?: number; min?: number };
const facts = (item: Evidence) => item.facts as Facts;

async function check(id: string, start: string, end: string, oracle: string) {
  const spec = CASES[id]!;
  const entry = services.services.find((service) => service.id === spec.service)!;
  const window = { start, end };
  const allowedServices = [entry.id, ...entry.dependencies].slice(0, 10);
  const ingested = await ingestIncident(pool, { schemaVersion: "1", source: "benchmark", sourceEventId: "reachability-" + stamp + "-" + id,
    environment: "lab", service: spec.service, symptom: "确定性运维取证检查", severity: "warning", observedAt: end, window, labels: {}, traceIds: [] },
  { method: "reachability", modelConfig: {}, configHash: "reachability", promptHash: "none", destinationId: null });
  const run = await claimNextRun(pool, { runId: ingested.runId!, workerId: "reachability", leaseSeconds: budgets.run.deadlineSeconds,
    deadlineSeconds: budgets.run.deadlineSeconds, maxAttempts: 1 });
  if (run === null) throw new Error("Unable to claim reachability run");
  const context = { runId: run.runId, environment: "lab", window, allowedServices, evidence: [] as Evidence[] };
  const tools = createToolRegistry({ pool, businessPool: business, mapping, repo: defaultRepository(root),
    allowedCodePaths: Object.fromEntries(services.services.map((item) => [item.id, item.allowedCodePaths])),
    scope: { ...context, attemptId: run.attemptId, maxEvidenceBytes: budgets.run.maxEvidenceBytesPerRun },
    allowedTables: entry.allowedDatabaseTables ?? [],
    allowedTablesByService: Object.fromEntries(services.services.map((item) => [item.id, item.allowedDatabaseTables ?? []])),
    urls: { prometheus: config.sources.prometheusUrl, jaeger: config.sources.jaegerUrl, opensearch: config.sources.opensearchUrl },
    buildContext: async () => context, onSubmitted: () => { throw new Error("The reachability audit never submits an Agent diagnosis"); },
  });
  const queries: object[] = [];
  async function query(expected: string, tool: string, params: object) {
    const result = await tools.find((item) => item.name === tool)!.execute("reach-" + (queries.length + 1), params);
    const details = result.details as Pick<ToolReply<unknown>, "status" | "evidenceIds" | "error">;
    const items = await loadEvidence(pool, context.runId, details.evidenceIds);
    context.evidence.push(...items);
    const visible = result.content.find((block) => block.type === "text")?.text;
    queries.push({ expected, tool, params, status: details.status, error: details.error?.code ?? null, errorMessage: details.error?.message,
      ...(details.status === "empty" && visible !== undefined ? { empty: JSON.parse(visible).data } : {}),
      evidence: items.map((item) => {
        const value = facts(item);
        return { id: item.id, service: item.service, source: item.source, rawRef: item.rawRef, window: item.window,
          summary: item.summary, role: labelEvidence(spec, item), traces: value.traces?.length, traceId: value.traceId,
          linkedServiceCalls: value.linkedServiceCalls,
          spans: value.spans?.filter((span) => span.service === entry.id && (span.durationMs > 1000 || span.dbRelation) ||
            /PaymentService\/Charge/i.test(span.operation)).map((span) => ({ ...span, selfTimeMs: value.verifiedSpanTiming?.find((timing) => timing.spanId === span.spanId)?.selfTimeMs })),
          max: value.max, min: value.min, requestCount: value.requestCount,
          samples: value.metric === "service_runtime" ? value.samples?.slice(-3) : undefined,
          rows: item.kind === "database" ? value.rows?.slice(0, 4) : undefined,
          applicationSignals: value.hits?.slice(0, 4).map((hit) => ({ traceId: hit.traceId,
            sqlState: /\b(55P03|42703)\b/.exec(logSignalText(hit))?.[1], lockTimeout: /lock timeout/i.test(logSignalText(hit)) })),
        };
      }),
    });
    return items;
  }
  async function lookupTrace(expected: string, args: object, focus: object, limit = 2) {
    const found = await query(expected, "find_traces", { ...window, ...args });
    for (const summary of found.flatMap((item) => facts(item).traces ?? []).slice(0, limit)) {
      await query(expected, "get_trace", { traceId: summary.traceId, ...focus });
    }
  }
  try {
    if (id === "T01") {
      await lookupTrace("调用方到支付的失败 RPC", { service: "checkout", status: "error", limit: 5 }, { service: "checkout" }, 3);
      await query("支付容器运行和健康状态（独立采集）", "query_metrics", { ...window, service: "payment", metric: "service_runtime" });
      await query("对照原 HTTP 指标工具的覆盖", "query_metrics", { ...window, service: "payment", metric: "http_request_rate" });
      await query("支付进程自己的日志", "search_logs", { ...window, service: "payment", limit: 10 });
      await query("支付的已登记部署，只能证明版本", "get_deployment", { service: "payment", at: end });
    } else if (id === "T03") {
      await lookupTrace("配送操作的慢服务端 Span、父子关系和自身耗时",
        { service: "shipping", operation: "POST /ship-order", spanKind: "server", minDurationMs: 6_000, limit: 5 },
        { service: "shipping", operation: "POST /ship-order" });
      await lookupTrace("同服务的正常操作样本",
        { service: "shipping", operation: "POST /get-quote", spanKind: "server", status: "success", limit: 5 },
        { service: "shipping", operation: "POST /get-quote" }, 1);
      await lookupTrace("同一发货操作的成功低延迟样本",
        { service: "shipping", operation: "POST /ship-order", spanKind: "server", status: "success", maxDurationMs: 1_000, limit: 3 },
        { service: "shipping", operation: "POST /ship-order" }, 1);
      for (const operation of [undefined, "/ship-order", "/get-quote"]) {
        await query(operation ? "独立应用直方图及请求量" : "原工具服务级聚合对照", "query_metrics",
          { ...window, service: "shipping", metric: "http_latency_p95", operation });
      }
    } else if (id === "T04") {
      const locks = await query("等待事务、阻塞事务和脱敏操作的窗口证据", "inspect_database",
        { ...window, service: entry.id, view: "locks", table: "catalog.products" });
      const logs = await query("应用实际收到的锁超时", "search_logs", { ...window, service: entry.id, text: "lock timeout", limit: 15 });
      const traceIds = new Set(logs.flatMap((item) => facts(item).hits?.map((hit) => hit.traceId).filter(Boolean) ?? []));
      const found = await query("发现慢且失败的应用链路", "find_traces",
        { ...window, service: entry.id, status: "error", minDurationMs: 3_000, limit: 10 });
      const waitingTraceIds = locks.flatMap((item) => (facts(item).rows as { waiting_trace_id?: string; waiting_ms?: number }[] | undefined) ?? [])
        .sort((a,b) => (b.waiting_ms ?? 0) - (a.waiting_ms ?? 0))
        .flatMap((row) => row.waiting_trace_id ? [row.waiting_trace_id] : []);
      for (const traceId of new Set([...found.flatMap((item) => facts(item).traces ?? [])
        .sort((a, b) => Number(traceIds.has(b.traceId)) - Number(traceIds.has(a.traceId))).map((trace) => trace.traceId), ...waitingTraceIds])) {
        if (queries.length >= 11) break;
        await query("用 PostgreSQL traceparent 或 Jaeger 索引证明同一语句等待", "get_trace", { traceId, service: entry.id });
      }
      await query("旧工具当前锁对照", "inspect_database", { service: entry.id, view: "locks", table: "catalog.products" });
    } else {
      await query("真实数据库异常 SQLSTATE 42703", "search_logs", { ...window, service: entry.id, text: "42703", limit: 15 });
      const deployed = await query("窗口内实际部署的代码版本", "get_deployment", { service: entry.id, at: end });
      const revision = deployed[0]?.source.revision;
      if (revision !== undefined) await query("登记版本中引用缺失列的代码", "search_code", { service: entry.id, revision, query: "marketing_title", limit: 8 });
      await query("授权表的当前实际列", "inspect_database", { service: entry.id, view: "schema", table: "catalog.products" });
    }
    const hypothesis = { id: "H1", service: spec.goldRootService!, mechanism: spec.goldMechanism!, revision: 1, claim: "评测证据审查",
      assessments: context.evidence.flatMap((item) => labelEvidence(spec, item) !== null ?
        [{ evidenceId: item.id, relation: "supports" as const, reason: "评测清单逐项核实" }] : []) };
    const selected = context.evidence.filter((item) => hypothesis.assessments.some(({ evidenceId }) => evidenceId === item.id));
    const investigation: InvestigationState = { hypotheses: [hypothesis], probes: [] };
    const root = { service: hypothesis.service, mechanism: hypothesis.mechanism, hypothesisId: hypothesis.id,
      explanation: hypothesis.claim, evidenceIds: selected.map((item) => item.id) };
    const review = reviewRootCause(root, { ...context, investigation });
    const pairs = compatibleEvidencePairs(hypothesis, selected);
    emit({ case: id, runId: run.runId, window, fixture: oracle.slice(-3_000),
      layers: { source: "verified_fixture", tooling: queries, autonomousSelection: "not_executed", autonomousAssociation: "not_executed",
        deterministicAssociation: hypothesis.assessments.map(({ evidenceId }) => evidenceId), reviewerReady: review.ready, issues: review.issues, independentPairs: pairs } });
    console.log(id, "queries=" + queries.length, "reviewerReady=" + review.ready, "independentPairs=" + pairs.length, review.issues.map(({ keyword }) => keyword).join(","));
  } finally {
    await withTransaction(pool, async (client) => {
      await client.query("UPDATE analysis_runs SET status='cancelled', finished_at=now(), lease_token=NULL WHERE id=$1 AND lease_token=$2", [run.runId, run.leaseToken]);
      await client.query("UPDATE run_attempts SET status='cancelled', finished_at=now() WHERE id=$1 AND lease_token=$2", [run.attemptId, run.leaseToken]);
    });
  }
}

const sampler = startOperationalSampler(pool, services, config.sources.businessDbReadonlyUrl);
try {
  await sampler.ready();
  for (const id of ids) {
    let failure: unknown;
    try {
      console.log(id, "validating fixture and collecting live evidence");
      const prepared = await controller(id, "prepare");
      const start = observationStart(prepared.stdout);
      if (start === undefined) throw new Error("Missing observation start");
      const end = new Date().toISOString();
      await wait(6_000);
      await check(id, start, end, prepared.stdout);
    } catch (error) {
      failure = error;
      const problem = error as { message: string; stdout?: string; stderr?: string };
      emit({ case: id, status: "audit_failed", message: [problem.message, problem.stdout, problem.stderr].filter(Boolean).join("\n").slice(-5_000) });
      console.error(id, problem.message.slice(0, 500));
    } finally {
      await controller(id, "recover");
    }
    if (failure !== undefined) process.exitCode = 1;
  }
} finally {
  await sampler.stop();
  await business?.end();
  await pool.end();
  console.log(output);
}
