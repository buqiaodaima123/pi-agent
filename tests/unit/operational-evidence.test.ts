import { afterEach, expect, it, vi } from "vitest";
import { findTraces } from "../../src/adapters/jaeger.js";
import { queryMetric } from "../../src/adapters/prometheus.js";
import { providerFailure } from "../../bench/provider.js";
import { loadTelemetryMapping } from "../../src/config.js";
import { compatibleEvidencePairs } from "../../src/domain/diagnosis.js";
import type { Evidence } from "../../src/domain/evidence.js";
import { mechanismEvidence } from "../../src/domain/investigation.js";
import { queryError } from "../../src/tools/contracts.js";

const window = { start: "2026-11-01T00:00:00.000Z", end: "2026-11-01T00:04:00.000Z" };
const at = (sec: number) => new Date(Date.parse(window.start) + sec * 1_000).toISOString();
const epoch = (sec: number) => Date.parse(at(sec));
const mapping = loadTelemetryMapping(process.cwd());
function evidence(id: string, kind: Evidence["kind"], backend: string, service: string, facts: unknown): Evidence {
  return { id, kind, service, runId: "run", attemptId: "attempt", toolCallId: id, tool: kind === "trace" ? "get_trace" : "query",
    environment: "lab", observedAt: window.end, collectedAt: window.end, temporalScope: "incident_window", window,
    source: { backend, queryHash: id }, summary: id, facts, rawRef: "evidence/" + id, contentHash: id, truncated: false };
}

afterEach(() => vi.unstubAllGlobals());

it("RPC 不可达需要独立容器状态，重复 Trace 日志和仍运行的副本无法佐证停机", () => {
  const traceId = "1234567890abcdef";
  const target = { service: "billing", mechanism: "dependency_unavailable" as const };
  const trace = evidence("trace", "trace", "jaeger", "orders", { traceId, spans: [{ operation: "BillingService/Pay",
    spanId: "p", service: "orders", error: true, statusCode: "UNAVAILABLE", startTimeMs: epoch(12), durationMs: 20 }] });
  const mirror = evidence("log", "log", "opensearch", "orders", { hits: [{ traceId, body: "billing connection refused" }] });
  expect(compatibleEvidencePairs(target, [trace, mirror])).toEqual([]);
  const stopped = { state: "exited", running: false, finishedAt: at(10) };
  const samples = [at(11), at(13)].map((time) => ({ at: time, instances: [stopped] }));
  const runtime = evidence("runtime", "metric", "docker-runtime", "billing", { metric: "service_runtime", samples });
  expect(mechanismEvidence(target, runtime)).toBe("corroborating");
  expect(compatibleEvidencePairs(target, [trace, runtime])).toEqual([["trace", "runtime"]]);
  const replica = { ...runtime, facts: { metric: "service_runtime",
    samples: samples.map((sample) => ({ ...sample, instances: [stopped, { running: true, state: "running" }] })) } };
  expect(compatibleEvidencePairs(target, [trace, replica])).toEqual([]);
});

it("慢客户端不能替服务端归因，独立延迟指标必须来自对应路由", () => {
  const target = { service: "warehouse", mechanism: "dependency_latency" as const };
  const server = { spanId: "s", parentSpanId: null, operation: "POST /dispatch", service: "warehouse", spanKind: "server", durationMs: 9_000 };
  const trace = evidence("trace", "trace", "jaeger", "warehouse", { spans: [server], verifiedSpanTiming: [{ spanId: "s", selfTimeMs: 8_500 }] });
  const other = evidence("metric", "metric", "prometheus", "warehouse", {
    metric: "http_latency_p95", max: 9_000, unit: "milliseconds", sampleCount: 3, requestCount: 2, operation: "/quote",
  });
  expect(compatibleEvidencePairs(target, [trace, other])).toEqual([]);
  const metric = { ...other, facts: { ...(other.facts as object), operation: "/dispatch" } };
  expect(compatibleEvidencePairs(target, [trace, metric])).toEqual([["trace", "metric"]]);
  expect(mechanismEvidence(target, { ...trace, facts: { spans: [{ ...server, spanKind: "client" }] } })).toBe("context");
});

it("数据库 Span 的锁错误必须与独立采样的同应用、同表、同时段匹配", () => {
  const target = { service: "inventory", mechanism: "database_lock" as const };
  const trace = evidence("trace", "trace", "jaeger", "inventory", { traceId: "test-trace", spans: [{ service: "inventory",
    error: true, dbRelation: "public.stock", dbLockSignal: "lock_timeout", startTimeMs: epoch(20), durationMs: 6_000 }] });
  const row = { at: at(23), waiting_application: "inventory", relation_schema: "public", relation: "stock", waiting_pid: 10, blocking_pid: 11 };
  const lock = (value: object) => evidence("pg", "database", "postgres", "inventory", { view: "locks", rows: [value] });
  expect(compatibleEvidencePairs(target, [trace, lock(row)])).toEqual([["trace", "pg"]]);
  for (const mismatch of [{ at: at(28) }, { relation: "other" }, { waiting_application: "other" }, { waiting_trace_id: "another-trace" }]) {
    expect(compatibleEvidencePairs(target, [trace, lock({ ...row, ...mismatch })])).toEqual([]);
  }
});

it("缺少数据库客户端 span 时需要同一请求里可解释主要耗时的实际锁等待", () => {
  const target = { service: "inventory", mechanism: "database_lock" as const };
  const traceId = "1234567890abcdef1234567890abcdef";
  const business = (calls: object[]) => evidence("trace", "trace", "jaeger", "inventory", { traceId, linkedServiceCalls: calls });
  const call = { service: "inventory", error: true, startTimeMs: epoch(20), durationMs: 6_000 };
  const row = { at: at(24), waiting_application: "inventory", wait_event_type: "Lock", waiting_trace_id: traceId,
    waiting_pid: 10, blocking_pid: 11, waiting_ms: 3_950 };
  const lock = (value: object) => evidence("pg", "database", "postgres", "inventory", { view: "locks", rows: [value] });
  expect(compatibleEvidencePairs(target, [lock(row), business([call])])).toEqual([["pg", "trace"]]);
  expect(compatibleEvidencePairs(target, [lock({ ...row, waiting_ms: 200 }), business([call])])).toEqual([]);
  expect(compatibleEvidencePairs(target, [lock({ ...row, waiting_trace_id: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" }), business([call])])).toEqual([]);
  expect(compatibleEvidencePairs(target, [lock(row), business([call, call])])).toEqual([]);
});

it("精确路由 PromQL 会转义参数且只使用观察窗内的直方图", async () => {
  const fetch = vi.fn(async (_url: string) => Response.json({ status: "success", data: { result: [] } }));
  vi.stubGlobal("fetch", fetch);
  await queryMetric("http://prometheus", mapping, "http_latency_p95", "warehouse", 1_000, window, '/quote"other');
  const range = new URL(fetch.mock.calls[0]![0]);
  expect(range.searchParams.get("query")).toContain('http_route="/quote\\"other"');
  expect(range.searchParams.get("start")).toBe(at(120));
  expect(new URL(fetch.mock.calls[1]![0]).searchParams.get("time")).toBe(window.end);
});

it("调用链的服务、操作、类型和最小耗时在同一个 span 上匹配", async () => {
  const span = (s: string, ms: number, kind: string) => ({ spanID: s + kind, operationName: "POST /dispatch", processID: s,
    startTime: epoch(20) * 1000, duration: ms * 1_000, tags: [{ key: "span.kind", value: kind }] });
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({ data: [
    { traceID: "downstream", processes: { a: { serviceName: "warehouse" }, b: { serviceName: "carrier" } },
      spans: [span("a", 200, "server"), span("a", 9000, "client"), span("b", 8000, "server")] },
    { traceID: "local", processes: { a: { serviceName: "warehouse" } }, spans: [span("a", 9000, "server")] },
  ] })));
  const results = await findTraces("http://jaeger", mapping.sources.jaeger,
    { service: "warehouse", startIso: window.start, endIso: window.end, operation: "POST /dispatch", spanKind: "server", minDurationMs: 8_000, limit: 5 });
  expect(results.map(({ traceId }) => traceId)).toEqual(["local"]);
});

it("保留供应商余额、查询权限、数据缺失和超时的分类", () => {
  expect(providerFailure(new Error("402 Insufficient Balance"))).toBe("provider_balance");
  expect(providerFailure(new Error("BUDGET_EXCEEDED: input_tokens"))).toBeNull();
  expect(queryError(new Error("prometheus HTTP 403")).error?.code).toBe("PERMISSION_DENIED");
  expect(queryError(new Error("DATA_NOT_READY: no samples")).error?.code).toBe("DATA_NOT_READY");
  expect(queryError(Object.assign(new Error("query canceled"), { code: "57014" })).error?.code).toBe("TIMEOUT");
});
