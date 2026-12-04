import { obj, str, oneOf, opt, type Static } from "@earendil-works/pi-schema";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import type pg from "pg";
import { queryMetric, type MetricTemplateId } from "../adapters/prometheus.js";
import type { TelemetryMapping } from "../config.js";
import { saveEvidence } from "../evidence/store.js";
import { operationalSamples } from "../evidence/operational-samples.js";
import { assertInScope, assertWindow, queryError, replyError, replyOk, toAgentResult } from "./contracts.js";

export const metricParameters = obj({
  service: str({ minLength: 1, maxLength: 100 }),
  metric: oneOf(["http_error_rate", "http_request_rate", "http_latency_p95", "service_runtime"]),
  operation: opt(str({ minLength: 1, maxLength: 180 })),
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
  readonly suppliedTraceIds?: readonly string[];
  readonly maxEvidenceBytes?: number;
}

export function createQueryMetricsTool(deps: { pool: pg.Pool; mapping: TelemetryMapping; baseUrl: string; scope: ToolScope }): AgentTool<typeof metricParameters, unknown> {
  return {
    name: "query_metrics",
    label: "查询服务指标",
    description: "查应用 HTTP 错误率、请求率、P95（毫秒），operation 填精确路由路径，可比较同一服务的各操作。service_runtime 查窗口内独立采集的容器运行、退出和健康检查状态；缺失不代表停机。不接受原始 PromQL。",
    parameters: metricParameters,
    execute: async (toolCallId, params: MetricArgs) => {
      try {
        assertInScope(params.service, deps.scope.allowedServices);
        assertWindow(params.start, params.end, deps.scope.window);
        const window = { start: params.start, end: params.end };
        if (params.metric === "service_runtime") {
          if (params.operation !== undefined) throw new Error("INVALID_ARGUMENT: service_runtime 不接受 operation");
          const result = await operationalSamples(deps.pool, deps.scope.environment, params.service, "docker_runtime", window);
          if (result.samples.length === 0) return toAgentResult(replyError("DATA_NOT_READY", "该服务在窗口内没有容器运行状态采样"));
          const states = [...new Set(result.samples.flatMap((sample) =>
            (sample.instances as { state: string }[] | undefined)?.map(({ state }) => state) ?? []))];
          const evidence = await saveEvidence(deps.pool, {
            maxRunBytes: deps.scope.maxEvidenceBytes, runId: deps.scope.runId, attemptId: deps.scope.attemptId,
            toolCallId, tool: "query_metrics", kind: "metric", service: params.service, environment: deps.scope.environment,
            observedAt: new Date().toISOString(), temporalScope: "incident_window", window,
            source: { backend: "docker-runtime", queryHash: "service_runtime:" + params.service },
            summary: params.service + " 容器状态样本 " + result.samples.length + "，状态 " + states.join(", "),
            facts: { metric: params.metric, samples: result.samples.slice(-40) }, truncated: result.truncated || result.samples.length > 40,
          });
          return toAgentResult(replyOk({ metric: params.metric, states, sampleCount: result.samples.length,
            samples: result.samples.slice(-5) }, [evidence.id], result.truncated));
        }
        if (params.operation !== undefined && !params.operation.startsWith("/")) throw new Error("INVALID_ARGUMENT: operation 必须为以 / 开头的 HTTP 路由");
        const result = await queryMetric(deps.baseUrl, deps.mapping, params.metric as MetricTemplateId, params.service, undefined, window, params.operation);
        if (result.samples.length === 0) {
          return toAgentResult(
            replyError("DATA_NOT_READY", "该模板在窗口内没有有效样本。可能是仪表未采集、没有流量、路由不匹配或导出延迟。"),
          );
        }
        const latest = result.samples.at(-1)!;
        const values = result.samples.map((sample) => sample.value);
        const min = Math.min(...values);
        const max = Math.max(...values);
        const points = [...new Set(result.samples.map((sample) => sample.timestampMs))];
        const step = result.stepMs ?? 15_000;
        const coveredWindow = points.length >= 2 && points[0]! - Date.parse(params.start) <= step &&
          Date.parse(params.end) - latest.timestampMs <= step * 2 &&
          points.every((point, index) => index === 0 || point - points[index - 1]! <= step * 2);
        const evidence = await saveEvidence(deps.pool, {
          maxRunBytes: deps.scope.maxEvidenceBytes,
          runId: deps.scope.runId,
          attemptId: deps.scope.attemptId,
          toolCallId,
          tool: "query_metrics",
          kind: "metric",
          service: params.service,
          environment: deps.scope.environment,
          observedAt: new Date().toISOString(),
          temporalScope: "incident_window",
          window,
          source: { backend: "prometheus", queryHash: result.queryHash },
          summary: params.service + " " + params.metric + "，末次 " + latest.value.toFixed(4) + "，区间峰值 " + max.toFixed(4) + " " + result.unit,
          facts: { metric: params.metric, operation: params.operation, requestCount: result.requestCount, unit: result.unit, min, max, coveredWindow,
            sampleCount: values.length, samples: result.samples.slice(-20) },
          truncated: result.samples.length > 20,
        });
        return toAgentResult(replyOk({
          metric: params.metric, operation: params.operation, requestCount: result.requestCount, value: latest.value, min, max, coveredWindow, unit: result.unit, sampleCount: values.length,
          lastSampleAt: new Date(latest.timestampMs).toISOString(),
        }, [evidence.id]));
      } catch (error) {
        return toAgentResult(queryError(error));
      }
    },
  };
}
