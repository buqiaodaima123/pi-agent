import { obj, str, opt, int, type Static } from "@earendil-works/pi-schema";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import type pg from "pg";
import { findTraces, getTrace, type JaegerMapping } from "../adapters/jaeger.js";
import { saveEvidence } from "../evidence/store.js";
import { assertInScope, assertWindow, replyEmpty, replyError, replyOk, toAgentResult } from "./contracts.js";
import type { ToolScope } from "./metrics.js";

export const findTracesParameters = obj({
  service: str({ minLength: 1, maxLength: 100 }),
  start: str({ minLength: 20, maxLength: 40 }),
  end: str({ minLength: 20, maxLength: 40 }),
  minDurationMs: opt(int({ minimum: 0, maximum: 600_000 })),
  limit: opt(int({ minimum: 1, maximum: 10 })),
});
export type FindTracesArgs = Static<typeof findTracesParameters>;

export const getTraceParameters = obj({ traceId: str({ minLength: 8, maxLength: 64 }) });
export type GetTraceArgs = Static<typeof getTraceParameters>;

export function createFindTracesTool(deps: { pool: pg.Pool; mapping: JaegerMapping; baseUrl: string; scope: ToolScope }): AgentTool<typeof findTracesParameters, unknown> {
  return {
    name: "find_traces",
    label: "查找调用链",
    description: "按服务与时间窗查找调用链摘要（最多 10 条），返回 traceId、涉及服务、耗时与错误标记。",
    parameters: findTracesParameters,
    execute: async (toolCallId, params: FindTracesArgs) => {
      try {
        assertInScope(params.service, deps.scope.allowedServices);
        assertWindow(params.start, params.end, deps.scope.window);
        const tracesFound = await findTraces(deps.baseUrl, deps.mapping, {
          service: params.service,
          startIso: params.start,
          endIso: params.end,
          limit: params.limit ?? 10,
          ...(params.minDurationMs === undefined ? {} : { minDurationMs: params.minDurationMs }),
        });
        if (tracesFound.length === 0) return toAgentResult(replyEmpty({ total: 0 }));
        const evidence = await saveEvidence(deps.pool, {
          runId: deps.scope.runId, attemptId: deps.scope.attemptId, toolCallId, tool: "find_traces",
          kind: "trace", service: params.service, environment: deps.scope.environment,
          observedAt: new Date().toISOString(), temporalScope: "incident_window",
          window: { start: params.start, end: params.end },
          source: { backend: "jaeger", queryHash: "find:" + params.service },
          summary: params.service + " 命中 " + tracesFound.length + " 条链路，其中错误 " + tracesFound.filter((t) => t.error).length + " 条",
          facts: { traces: tracesFound },
          truncated: tracesFound.length >= (params.limit ?? 10),
        });
        return toAgentResult(replyOk({ traces: tracesFound }, [evidence.id]));
      } catch (error) {
        const message = (error as Error).message;
        if (message.startsWith("OUT_OF_SCOPE") || message.startsWith("INVALID_ARGUMENT")) return toAgentResult(replyError("OUT_OF_SCOPE", message));
        return toAgentResult(replyError("BACKEND_UNAVAILABLE", message, true));
      }
    },
  };
}

export function createGetTraceTool(deps: { pool: pg.Pool; mapping: JaegerMapping; baseUrl: string; scope: ToolScope }): AgentTool<typeof getTraceParameters, unknown> {
  return {
    name: "get_trace",
    label: "读取单条链路",
    description: "按 traceId 读取最多 200 个 span，保留父子关系与错误 span。",
    parameters: getTraceParameters,
    execute: async (toolCallId, params: GetTraceArgs) => {
      try {
        const trace = await getTrace(deps.baseUrl, deps.mapping, params.traceId);
        const errorSpans = trace.spans.filter((s) => s.error);
        const evidence = await saveEvidence(deps.pool, {
          runId: deps.scope.runId, attemptId: deps.scope.attemptId, toolCallId, tool: "get_trace",
          kind: "trace", service: deps.scope.allowedServices[0] ?? "unknown",
          environment: deps.scope.environment, observedAt: new Date().toISOString(),
          temporalScope: "incident_window", source: { backend: "jaeger", queryHash: "trace:" + params.traceId },
          summary: "trace " + params.traceId + " 共 " + trace.spans.length + " span，错误 " + errorSpans.length + " 个",
          facts: { traceId: trace.traceId, spanServices: [...new Set(trace.spans.map((s) => s.service))], spans: trace.spans.slice(0, 50) },
          truncated: trace.truncated || trace.spans.length > 50,
        });
        return toAgentResult(replyOk({ traceId: trace.traceId, spans: trace.spans.slice(0, 50), errorSpans: errorSpans.length }, [evidence.id], trace.truncated));
      } catch (error) {
        return toAgentResult(replyError("BACKEND_UNAVAILABLE", (error as Error).message, true));
      }
    },
  };
}
