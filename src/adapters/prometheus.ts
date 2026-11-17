import type { TelemetryMapping } from "../config.js";

/** Prometheus 只读适配：只允许配置里的模板，不接受模型传入的原始 PromQL。 */
export interface MetricSample {
  readonly labels: Record<string, string>;
  readonly value: number;
  readonly timestampMs: number;
}

export interface MetricResult {
  readonly unit: string;
  readonly samples: readonly MetricSample[];
  readonly queryHash: string;
}

export type MetricTemplateId = "http_error_rate" | "http_request_rate" | "http_latency_p95";

export async function queryMetric(
  baseUrl: string,
  mapping: TelemetryMapping,
  templateId: MetricTemplateId,
  service: string,
  timeoutMs = 8_000,
): Promise<MetricResult> {
  const template = mapping.metricTemplates[templateId];
  if (template === undefined || template.query === null) {
    throw new Error("DATA_NOT_READY: metric template not verified: " + templateId);
  }
  const expr = template.query.replace(/\$service/g, service);
  const url = baseUrl + "/api/v1/query?query=" + encodeURIComponent(expr);
  const response = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
  if (!response.ok) throw new Error("prometheus HTTP " + response.status);
  const json = (await response.json()) as {
    status: string;
    data?: { result?: Array<{ metric: Record<string, string>; value: [number, string] }> };
  };
  if (json.status !== "success") throw new Error("prometheus query failed");
  const samples = (json.data?.result ?? []).map((item) => ({
    labels: item.metric,
    value: Number(item.value[1]),
    timestampMs: item.value[0] * 1000,
  }));
  return { unit: template.unit, samples, queryHash: hash(expr) };
}

function hash(text: string): string {
  let h = 0;
  for (let i = 0; i < text.length; i += 1) h = (Math.imul(31, h) + text.charCodeAt(i)) | 0;
  return (h >>> 0).toString(16).padStart(8, "0");
}
