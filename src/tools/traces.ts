import { obj, str, opt, int, oneOf, type Static } from "@earendil-works/pi-schema";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import type pg from "pg";
import { findTraces, getTrace, type JaegerMapping } from "../adapters/jaeger.js";
import { saveEvidence } from "../evidence/store.js";
import { assertInScope, assertWindow, queryError, replyEmpty, replyError, replyOk, toAgentResult } from "./contracts.js";
import { createHash } from "node:crypto";
import type { ToolScope } from "./metrics.js";

export const findTracesParameters = obj({
  service: str({ minLength: 1, maxLength: 100 }),
  start: str({ minLength: 20, maxLength: 40 }),
  end: str({ minLength: 20, maxLength: 40 }),
  minDurationMs: opt(int({ minimum: 0, maximum: 600_000 })),
  maxDurationMs: opt(int({ minimum: 0, maximum: 600_000 })),
  limit: opt(int({ minimum: 1, maximum: 10 })),
  operation: opt(str({ minLength: 1, maxLength: 180 })),
  spanKind: opt(oneOf(["client", "server", "internal", "producer", "consumer"])),
  status: opt(oneOf(["success", "error"])),
});
export type FindTracesArgs = Static<typeof findTracesParameters>;

export const getTraceParameters = obj({ traceId: str({ minLength: 8, maxLength: 64 }), service: opt(str({ minLength: 1, maxLength: 100 })),
  operation: opt(str({ minLength: 1, maxLength: 180 })) });
export type GetTraceArgs = Static<typeof getTraceParameters>;

interface TraceToolDeps {
  pool: pg.Pool; mapping: JaegerMapping; baseUrl: string; scope: ToolScope; discovered: Set<string>;
  allowedTables?: readonly string[]; allowedTablesByService?: Readonly<Record<string, readonly string[]>>;
  databaseTraces?: ReadonlyMap<string, string>;
}

export function createFindTracesTool(deps: TraceToolDeps): AgentTool<typeof findTracesParameters, unknown> {
  return {
    name: "find_traces",
    label: "查找调用链",
    description: "按服务和窗口查找最多 10 条链路。可按同一 span 的精确操作名（如 POST /path）、客户端/服务端、正常/错误和耗时上下限筛选，以对比同一操作的快慢请求。空结果仅表示未匹配。",
    parameters: findTracesParameters,
    execute: async (toolCallId, params: FindTracesArgs) => {
      try {
        assertInScope(params.service, deps.scope.allowedServices);
        assertWindow(params.start, params.end, deps.scope.window);
        if ((params.minDurationMs ?? 0) > (params.maxDurationMs ?? Infinity)) throw new Error("INVALID_ARGUMENT: 耗时下限大于上限");
        const traces = await findTraces(deps.baseUrl, deps.mapping, {
          service: params.service,
          startIso: params.start,
          endIso: params.end,
          limit: params.limit ?? 10,
          operation: params.operation, status: params.status, spanKind: params.spanKind, maxDurationMs: params.maxDurationMs,
          ...(params.minDurationMs === undefined ? {} : { minDurationMs: params.minDurationMs }),
        });
        const tracesFound = traces.filter((trace) => trace.services.includes(params.service) &&
          (trace.matchingSpanCount !== undefined || trace.startTimeMs >= Date.parse(params.start) && trace.startTimeMs <= Date.parse(params.end)))
          .map((trace) => ({ ...trace, services: trace.services.filter((service) => deps.scope.allowedServices.includes(service)) }));
        if (tracesFound.length === 0) return toAgentResult(replyEmpty({ total: 0, meaning: "本次有界查询未匹配，不代表服务正常或没有遥测" }));
        const evidence = await saveEvidence(deps.pool, {
          maxRunBytes: deps.scope.maxEvidenceBytes,
          runId: deps.scope.runId, attemptId: deps.scope.attemptId, toolCallId, tool: "find_traces",
          kind: "trace", service: params.service, environment: deps.scope.environment,
          observedAt: new Date().toISOString(), temporalScope: "incident_window",
          window: { start: params.start, end: params.end },
          source: { backend: "jaeger", queryHash: createHash("sha256").update(JSON.stringify(params)).digest("hex") },
          summary: params.service + " 命中 " + tracesFound.length + " 条链路，其中错误 " + tracesFound.filter((t) => t.error).length + " 条",
          facts: { traces: tracesFound, selection: { operation: params.operation, spanKind: params.spanKind, status: params.status,
            minDurationMs: params.minDurationMs, maxDurationMs: params.maxDurationMs } },
          truncated: tracesFound.length >= (params.limit ?? 10),
        });
        for (const trace of tracesFound) deps.discovered.add(trace.traceId);
        return toAgentResult(replyOk({ traces: tracesFound }, [evidence.id]));
      } catch (error) {
        return toAgentResult(queryError(error));
      }
    },
  };
}

export function createGetTraceTool(deps: TraceToolDeps): AgentTool<typeof getTraceParameters, unknown> {
  return {
    name: "get_trace",
    label: "读取单条链路",
    description: "读取告警、find_traces 或历史锁采样提供的 traceId。可优先展示指定服务/操作及其父子 span；保留 client/server 类型、父子关系和完整时的自身耗时。只返回授权服务且在窗口内完成的 span。",
    parameters: getTraceParameters,
    execute: async (toolCallId, params: GetTraceArgs) => {
      try {
        if (!deps.discovered.has(params.traceId)) return toAgentResult(replyError("OUT_OF_SCOPE", "请使用本次告警、find_traces 或历史锁采样返回的 traceId"));
        if (params.service !== undefined) assertInScope(params.service, deps.scope.allowedServices);
        if (params.operation !== undefined && params.service === undefined) throw new Error("INVALID_ARGUMENT: 指定 operation 时需明确 service");
        const trace = await getTrace(deps.baseUrl, deps.mapping, params.traceId);
        const start = Date.parse(deps.scope.window.start);
        const end = Date.parse(deps.scope.window.end);
        const inWindow = trace.spans.filter((span) =>
          span.startTimeMs + span.durationMs >= start && span.startTimeMs + span.durationMs <= end);
        const spans = inWindow.filter((span) => deps.scope.allowedServices.includes(span.service))
          .map(({ dbRelation, dbLockSignal, ...span }) => {
            const tables = deps.allowedTablesByService === undefined ? deps.allowedTables : deps.allowedTablesByService[span.service];
            return { ...span, ...(dbRelation !== undefined && tables?.includes(dbRelation) ? { dbRelation, dbLockSignal } : {}) };
          });
        const waitingService = deps.databaseTraces?.get(params.traceId);
        // Expose only the incoming call's already-authorized target and timing. No caller metadata is disclosed.
        const linkedServiceCalls = waitingService === undefined ? [] : inWindow.filter((span) => {
          const rpcService = span.operation.split("/").filter(Boolean)[0]?.split(".").at(-1)?.replace(/Service$/i, "");
          return span.rpcSystem === "grpc" && span.spanKind === "client" &&
            rpcService?.replace(/[-_]/g, "").toLowerCase() === waitingService.replace(/[-_]/g, "").toLowerCase();
        }).map(({ operation, durationMs, startTimeMs, error, statusCode }) =>
          ({ service: waitingService, operation, durationMs, startTimeMs, error, statusCode }));
        const primaryService = deps.scope.allowedServices.find((service) => spans.some((span) => span.service === service)) ??
          (linkedServiceCalls.length > 0 ? waitingService : undefined);
        if (primaryService === undefined) return toAgentResult(replyError("OUT_OF_SCOPE", "该链路未找到本次排查服务和时间窗内的 span"));
        const errorSpans = spans.filter((s) => s.error);
        const timing = trace.truncated ? [] : verifiedSpanTiming(trace.spans, spans);
        const focus = spans.filter((span) => span.service === params.service && (params.operation === undefined || span.operation === params.operation));
        const focused = new Set(focus.flatMap((span) => [span.spanId, span.parentSpanId, ...spans.filter((child) => child.parentSpanId === span.spanId).map((child) => child.spanId)]));
        const visible = [...spans].sort((a, b) => Number(focused.has(b.spanId)) - Number(focused.has(a.spanId)) ||
          a.startTimeMs - b.startTimeMs).slice(0, 16);
        const selfTimes = new Map(timing.map(({ spanId, selfTimeMs }) => [spanId, selfTimeMs]));
        const evidence = await saveEvidence(deps.pool, {
          maxRunBytes: deps.scope.maxEvidenceBytes,
          runId: deps.scope.runId, attemptId: deps.scope.attemptId, toolCallId, tool: "get_trace",
          kind: "trace", service: primaryService,
          environment: deps.scope.environment, observedAt: new Date().toISOString(),
          temporalScope: "incident_window", window: deps.scope.window, source: { backend: "jaeger", queryHash: "trace:" + params.traceId },
          summary: "trace " + params.traceId + " 范围内 " + spans.length + " span，错误 " + errorSpans.length + " 个" +
            (linkedServiceCalls.length ? "，通过数据库 Trace ID 关联到服务的 RPC " + linkedServiceCalls.length + " 条" : ""),
          facts: { traceId: trace.traceId, spanServices: [...new Set(spans.map((s) => s.service))], spans,
            verifiedSpanTiming: timing, ...(linkedServiceCalls.length ? { linkedServiceCalls } : {}) },
          truncated: trace.truncated || spans.length < trace.spans.length,
        });
        return toAgentResult(replyOk({ traceId: trace.traceId, spans: visible.map((span) => ({ ...span, selfTimeMs: selfTimes.get(span.spanId) })),
          ...(linkedServiceCalls.length ? { linkedServiceCalls: linkedServiceCalls.slice(0, 5) } : {}),
          scopedSpanCount: spans.length, errorSpans: errorSpans.length }, [evidence.id],
        evidence.truncated || spans.length > visible.length || linkedServiceCalls.length > 5));
      } catch (error) {
        return toAgentResult(queryError(error));
      }
    },
  };
}

type TimingSpan = { spanId: string; parentSpanId: string | null; startTimeMs: number; durationMs: number };

/** Compute exclusive time before the display cap. Hidden or missing child spans cannot attest service-local latency. */
export function verifiedSpanTiming(source: readonly TimingSpan[], scoped: readonly TimingSpan[]) {
  const visible = new Set(scoped.map((span) => span.spanId));
  return scoped.flatMap((span) => {
    if (span.durationMs < 1_000) return [];
    const children = source.filter((item) => item.parentSpanId === span.spanId);
    if (children.some((child) => !visible.has(child.spanId))) return [];
    let boundary = span.startTimeMs;
    let covered = 0;
    for (const child of children.sort((a, b) => a.startTimeMs - b.startTimeMs)) {
      const end = Math.min(span.startTimeMs + span.durationMs, child.startTimeMs + child.durationMs);
      covered += Math.max(0, end - Math.max(boundary, child.startTimeMs));
      boundary = Math.max(boundary, end);
    }
    return [{ spanId: span.spanId, selfTimeMs: Math.floor(span.durationMs - covered) }];
  });
}
