import { obj, str, oneOf, type Static } from "@earendil-works/pi-schema";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import type pg from "pg";
import { queryMetric, type MetricTemplateId } from "../adapters/prometheus.js";
import type { TelemetryMapping } from "../config.js";
import { saveEvidence } from "../evidence/store.js";
import { assertInScope, assertWindow, replyEmpty, replyError, replyOk, toAgentResult } from "./contracts.js";

export const metricParameters = obj({
  service: str({ minLength: 1, maxLength: 100 }),
  metric: oneOf(["http_error_rate", "http_request_rate", "http_latency_p95"]),
  start: str({ minLength: 20, maxLength: 40 }),
  end: str({ minLength: 20, maxLength: 40 }),
});
export type MetricArgs = Static<typeof metricParameters>;

export interface ToolScope {
  readonly runId: string;
  readonly attemptId: string;
  readonly environment: string;
  readonly allowedServices: readonly string[];
  readonly window: { start: string; end: string };
}

export function createQueryMetricsTool(deps: { pool: pg.Pool; mapping: TelemetryMapping; baseUrl: string; scope: ToolScope }): AgentTool<typeof metricParameters, unknown> {
  return {
    name: "query_metrics",
    label: "查询服务指标",
    description: "按服务查询固定模板指标（错误率/请求率/P95 延迟）。只能使用注册的模板，不接受原始 PromQL。",
    parameters: metricParameters,
    execute: async (toolCallId, params: MetricArgs) => {
      try {
        assertInScope(params.service, deps.scope.allowedServices);
        assertWindow(params.start, params.end, deps.scope.window);
        const result = await queryMetric(deps.baseUrl, deps.mapping, params.metric as MetricTemplateId, params.service);
        if (result.samples.length === 0) {
          return toAgentResult(
            replyEmpty({
              metric: params.metric,
              samples: [],
              hint: "该模板在窗口内没有样本：gRPC 服务通常没有 http_* 指标，请改用 search_logs / find_traces，不要重复查询同一模板",
            }),
          );
        }
        const value = result.samples[0]?.value ?? 0;
        const evidence = await saveEvidence(deps.pool, {
          runId: deps.scope.runId,
          attemptId: deps.scope.attemptId,
          toolCallId,
          tool: "query_metrics",
          kind: "metric",
          service: params.service,
          environment: deps.scope.environment,
          observedAt: new Date().toISOString(),
          temporalScope: "incident_window",
          window: { start: params.start, end: params.end },
          source: { backend: "prometheus", queryHash: result.queryHash },
          summary: params.service + " " + params.metric + " = " + value.toFixed(4) + " " + result.unit,
          facts: { unit: result.unit, samples: result.samples.slice(0, 20) },
          truncated: result.samples.length > 20,
        });
        return toAgentResult(replyOk({ metric: params.metric, value, unit: result.unit, sampleCount: result.samples.length }, [evidence.id]));
      } catch (error) {
        const message = (error as Error).message;
        if (message.startsWith("OUT_OF_SCOPE")) return toAgentResult(replyError("OUT_OF_SCOPE", message));
        if (message.startsWith("INVALID_ARGUMENT")) return toAgentResult(replyError("INVALID_ARGUMENT", message));
        if (message.startsWith("DATA_NOT_READY")) return toAgentResult(replyError("DATA_NOT_READY", message));
        return toAgentResult(replyError("BACKEND_UNAVAILABLE", message, true));
      }
    },
  };
}
