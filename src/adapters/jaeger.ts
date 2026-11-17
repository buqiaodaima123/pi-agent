import type { TelemetryMapping } from "../config.js";

/** Jaeger v2 只读适配：base_path 来自配置（/jaeger/ui）。 */
export interface TraceSummary {
  readonly traceId: string;
  readonly services: readonly string[];
  readonly durationMs: number;
  readonly error: boolean;
  readonly startTimeMs: number;
}

export interface SpanSummary {
  readonly spanId: string;
  readonly parentSpanId: string | null;
  readonly operation: string;
  readonly service: string;
  readonly durationMs: number;
  readonly error: boolean;
  readonly statusCode: string | null;
}

export type JaegerMapping = TelemetryMapping["sources"]["jaeger"] & { readonly basePath?: string; readonly api?: { services: string; traces: string } };

function basePath(mapping: JaegerMapping): string {
  return mapping.basePath ?? "/jaeger/ui";
}

export async function listServices(baseUrl: string, mapping: JaegerMapping, timeoutMs = 8_000): Promise<string[]> {
  const response = await fetch(baseUrl + basePath(mapping) + "/api/services", { signal: AbortSignal.timeout(timeoutMs) });
  if (!response.ok) throw new Error("jaeger HTTP " + response.status);
  const json = (await response.json()) as { data?: string[] };
  return json.data ?? [];
}

export async function findTraces(
  baseUrl: string,
  mapping: JaegerMapping,
  params: { service: string; startIso: string; endIso: string; limit: number; minDurationMs?: number },
  timeoutMs = 8_000,
): Promise<TraceSummary[]> {
  const q = new URLSearchParams({
    service: params.service,
    start: String(Date.parse(params.startIso) * 1000),
    end: String(Date.parse(params.endIso) * 1000),
    limit: String(Math.min(params.limit, 10)),
  });
  if (params.minDurationMs !== undefined) q.set("minDuration", params.minDurationMs + "ms");
  const response = await fetch(baseUrl + basePath(mapping) + "/api/traces?" + q, { signal: AbortSignal.timeout(timeoutMs) });
  if (!response.ok) throw new Error("jaeger HTTP " + response.status);
  return summarize(await response.json());
}

export async function getTrace(baseUrl: string, mapping: JaegerMapping, traceId: string, timeoutMs = 8_000): Promise<{ traceId: string; spans: SpanSummary[]; truncated: boolean }> {
  const response = await fetch(baseUrl + basePath(mapping) + "/api/traces/" + encodeURIComponent(traceId), { signal: AbortSignal.timeout(timeoutMs) });
  if (!response.ok) throw new Error("jaeger HTTP " + response.status);
  const json = (await response.json()) as { data?: Array<{ traceID: string; spans?: RawSpan[]; processes?: Record<string, { serviceName: string }> }> };
  const trace = json.data?.[0];
  if (trace === undefined) throw new Error("trace not found: " + traceId);
  const spans = (trace.spans ?? []).slice(0, 200).map((span) => toSpan(span, trace.processes));
  return { traceId: trace.traceID, spans, truncated: (trace.spans?.length ?? 0) > spans.length };
}

interface RawSpan {
  spanID: string;
  operationName: string;
  startTime: number;
  duration: number;
  references?: Array<{ refType: string; spanID: string }>;
  tags?: Array<{ key: string; value: unknown }>;
  processID?: string;
}

function tagValue(span: RawSpan, key: string): unknown {
  return span.tags?.find((t) => t.key === key)?.value;
}

function toSpan(span: RawSpan, processes?: Record<string, { serviceName: string }>): SpanSummary {
  const parent = span.references?.find((r) => r.refType === "CHILD_OF")?.spanID ?? null;
  const status = tagValue(span, "otel.status_code");
  const error = tagValue(span, "error") === true || status === "ERROR" || String(tagValue(span, "otel.status_code")) === "ERROR";
  return {
    spanId: span.spanID,
    parentSpanId: parent,
    operation: span.operationName,
    service: String(tagValue(span, "service.name") ?? processes?.[span.processID ?? ""]?.serviceName ?? ""),
    durationMs: Math.round(span.duration / 1000),
    error,
    statusCode: tagValue(span, "http.status_code") === undefined ? null : String(tagValue(span, "http.status_code")),
  };
}

function summarize(json: unknown): TraceSummary[] {
  const data = (json as { data?: Array<{ traceID: string; spans?: RawSpan[]; processes?: Record<string, { serviceName: string }> }> }).data ?? [];
  return data.map((trace) => {
    const spans = trace.spans ?? [];
    const services = [
      ...new Set(spans.map((s) => String(tagValue(s, "service.name") ?? trace.processes?.[s.processID ?? ""]?.serviceName ?? ""))),
    ].filter((s) => s !== "");
    const error = spans.some((s) => tagValue(s, "error") === true || String(tagValue(s, "otel.status_code")) === "ERROR");
    const start = spans.length > 0 ? Math.min(...spans.map((s) => s.startTime)) : 0;
    const duration = spans.length > 0 ? Math.max(...spans.map((s) => s.duration)) : 0;
    return { traceId: trace.traceID, services, durationMs: Math.round(duration / 1000), error, startTimeMs: Math.round(start / 1000) };
  });
}
