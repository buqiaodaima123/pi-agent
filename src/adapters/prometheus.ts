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
  readonly stepMs?: number;
  readonly requestCount?: number;
}

export type MetricTemplateId = "http_error_rate" | "http_request_rate" | "http_latency_p95";

export async function queryMetric(
  baseUrl: string,
  mapping: TelemetryMapping,
  templateId: MetricTemplateId,
  service: string,
  timeoutMs = 8_000,
  window?: { start: string; end: string },
  operation?: string,
): Promise<MetricResult> {
  const template = mapping.metricTemplates[templateId];
  if (template === undefined || template.query === null) {
    throw new Error("DATA_NOT_READY: metric template not verified: " + templateId);
  }
  const selector = "service_name=" + JSON.stringify(service) +
    (operation === undefined ? "" : ",http_route=" + JSON.stringify(operation));
  let expr = template.query.replaceAll('service_name="$service"', () => selector).replace(/\$service/g, () => service);
  const durationSeconds = window === undefined ? 0 : Math.floor((Date.parse(window.end) - Date.parse(window.start)) / 1000);
  const httpLookbackSeconds = operation === undefined ? 0 : Math.max(30, 2 * (mapping.sources.prometheus.scrapeIntervalSeconds ?? 60));
  if (httpLookbackSeconds && window) {
    if (durationSeconds <= httpLookbackSeconds) throw new Error("DATA_NOT_READY: 按路由的指标窗口需超过 " + httpLookbackSeconds + " 秒以覆盖两次指标导出");
    expr = expr.replaceAll("[3m]", "[" + httpLookbackSeconds + "s]");
  }
  const query = new URLSearchParams({ query: expr });
  let stepMs: number | undefined;
  if (window !== undefined) {
    const stepSeconds = Math.max(15, Math.ceil((Date.parse(window.end) - Date.parse(window.start)) / 60_000));
    stepMs = stepSeconds * 1_000;
    query.set("start", new Date(Date.parse(window.start) + httpLookbackSeconds * 1_000).toISOString());
    query.set("end", window.end);
    query.set("step", String(stepSeconds));
  }
  const url = baseUrl + (window === undefined ? "/api/v1/query?" : "/api/v1/query_range?") + query;
  const signal = AbortSignal.timeout(timeoutMs);
  const countQuery = operation !== undefined && templateId === "http_latency_p95" && window !== undefined ? new URLSearchParams({
    query: "sum(increase(http_server_request_duration_seconds_count{" + selector + "}[" +
      durationSeconds + "s]))",
    time: window.end,
  }) : null;
  const [response, countResponse] = await Promise.all([fetch(url, { signal }),
    countQuery === null ? undefined : fetch(baseUrl + "/api/v1/query?" + countQuery, { signal })]);
  if (!response.ok) throw new Error("prometheus HTTP " + response.status);
  const json = (await response.json()) as {
    status: string;
    data?: { result?: Array<{ metric: Record<string, string>; value?: [number, string]; values?: Array<[number, string]> }> };
  };
  if (json.status !== "success") throw new Error("prometheus query failed");
  const samples = (json.data?.result ?? []).flatMap((item) => {
    const points = item.values ?? (item.value === undefined ? [] : [item.value]);
    return points.map(([timestamp, value]) => ({ labels: item.metric, value: Number(value), timestampMs: timestamp * 1000 }));
  }).filter((sample) => Number.isFinite(sample.value) && Number.isFinite(sample.timestampMs))
    .filter((sample) => window === undefined || (sample.timestampMs >= Date.parse(window.start) && sample.timestampMs <= Date.parse(window.end)))
    .sort((first, second) => first.timestampMs - second.timestampMs);
  if (countResponse && !countResponse.ok) throw new Error("prometheus HTTP " + countResponse.status);
  const countJson = await countResponse?.json() as { data?: { result?: { value?: [number, string] }[] } } | undefined;
  const count = Number(countJson?.data?.result?.[0]?.value?.[1]);
  return { unit: template.unit, samples, queryHash: hash(query.toString()), stepMs,
    ...(Number.isFinite(count) ? { requestCount: count } : {}) };
}

function hash(text: string): string {
  let h = 0;
  for (let i = 0; i < text.length; i += 1) h = (Math.imul(31, h) + text.charCodeAt(i)) | 0;
  return (h >>> 0).toString(16).padStart(8, "0");
}
