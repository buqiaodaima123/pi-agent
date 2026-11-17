import { obj, str, opt, int, type Static } from "@earendil-works/pi-schema";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import type pg from "pg";
import { searchLogs } from "../adapters/opensearch.js";
import type { TelemetryMapping } from "../config.js";
import { saveEvidence } from "../evidence/store.js";
import { assertInScope, assertWindow, replyEmpty, replyError, replyOk, toAgentResult } from "./contracts.js";
import type { ToolScope } from "./metrics.js";

export const logParameters = obj({
  service: str({ minLength: 1, maxLength: 100 }),
  start: str({ minLength: 20, maxLength: 40 }),
  end: str({ minLength: 20, maxLength: 40 }),
  severity: opt(str({ maxLength: 20 })),
  text: opt(str({ maxLength: 200 })),
  traceId: opt(str({ minLength: 8, maxLength: 64 })),
  limit: opt(int({ minimum: 1, maximum: 200 })),
});
export type LogArgs = Static<typeof logParameters>;

export function createSearchLogsTool(deps: { pool: pg.Pool; mapping: TelemetryMapping; baseUrl: string; scope: ToolScope }): AgentTool<typeof logParameters, unknown> {
  return {
    name: "search_logs",
    label: "查询日志",
    description: "按服务与冻结时间窗查询日志；支持关键词、严重级别、traceId 过滤。默认返回 50 条，最多 200 条。",
    parameters: logParameters,
    execute: async (toolCallId, params: LogArgs) => {
      try {
        assertInScope(params.service, deps.scope.allowedServices);
        assertWindow(params.start, params.end, deps.scope.window);
        const result = await searchLogs(deps.baseUrl, deps.mapping, {
          service: params.service,
          start: params.start,
          end: params.end,
          ...(params.severity === undefined ? {} : { severity: params.severity }),
          ...(params.text === undefined ? {} : { text: params.text }),
          ...(params.traceId === undefined ? {} : { traceId: params.traceId }),
          limit: params.limit ?? 50,
        });
        if (result.hits.length === 0) {
          return toAgentResult(
            replyEmpty({
              total: 0,
              query: params.text ?? null,
              hint: "该服务/关键词在本窗口没有日志：不要换关键词重复查同一服务，改用 find_traces / query_metrics / get_deployment。",
            }),
          );
        }
        const evidence = await saveEvidence(deps.pool, {
          runId: deps.scope.runId,
          attemptId: deps.scope.attemptId,
          toolCallId,
          tool: "search_logs",
          kind: "log",
          service: params.service,
          environment: deps.scope.environment,
          observedAt: new Date().toISOString(),
          temporalScope: "incident_window",
          window: { start: params.start, end: params.end },
          source: { backend: "opensearch", queryHash: result.queryHash },
          summary: params.service + " 日志命中 " + result.total + " 条；样本：" + result.hits.slice(0, 2).map((h) => h.body.slice(0, 80)).join(" | "),
          facts: { total: result.total, hits: result.hits.slice(0, 5) },
          truncated: result.truncated,
        });
        return toAgentResult(replyOk({ total: result.total, hits: result.hits.slice(0, 10) }, [evidence.id], result.truncated));
      } catch (error) {
        const message = (error as Error).message;
        if (message.startsWith("OUT_OF_SCOPE")) return toAgentResult(replyError("OUT_OF_SCOPE", message));
        if (message.startsWith("INVALID_ARGUMENT")) return toAgentResult(replyError("INVALID_ARGUMENT", message));
        if (message.startsWith("DATA_NOT_READY")) return toAgentResult(replyError("DATA_NOT_READY", message));
        if (message.includes("timeout")) return toAgentResult(replyError("TIMEOUT", message, true));
        return toAgentResult(replyError("BACKEND_UNAVAILABLE", message, true));
      }
    },
  };
}
