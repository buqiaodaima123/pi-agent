import type { TelemetryMapping } from "../config.js";

/** Jaeger v2 只读适配：base_path 来自配置（/jaeger/ui）。 */
export interface TraceSummary {
  readonly traceId: string;
  readonly services: readonly string[];
  readonly durationMs: number;
  readonly error: boolean;
  readonly startTimeMs: number;
  readonly matchingSpanCount?: number;
}

export interface SpanSummary {
  readonly spanId: string;
  readonly parentSpanId: string | null;
  readonly operation: string;
  readonly service: string;
  readonly durationMs: number;
  readonly startTimeMs: number;
  readonly error: boolean;
  readonly statusCode: string | null;
  readonly spanKind: string | null;
  readonly rpcSystem?: string;
  readonly dbRelation?: string;
  readonly dbLockSignal?: "lock_timeout" | "deadlock";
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
  params: { service: string; startIso: string; endIso: string; limit: number; minDurationMs?: number;
    operation?: string; status?: "success" | "error"; spanKind?: string; maxDurationMs?: number },
  timeoutMs = 8_000,
): Promise<TraceSummary[]> {
  const targeted = params.operation !== undefined || params.status !== undefined || params.spanKind !== undefined || params.maxDurationMs !== undefined;
  const q = new URLSearchParams({
    service: params.service,
    start: String(Date.parse(params.startIso) * 1000),
    end: String(Date.parse(params.endIso) * 1000),
    limit: String(targeted ? 40 : Math.min(params.limit, 10)),
  });
  if (params.operation !== undefined) q.set("operation", params.operation);
  if (params.minDurationMs !== undefined) q.set("minDuration", params.minDurationMs + "ms");
  const response = await fetch(baseUrl + basePath(mapping) + "/api/traces?" + q, { signal: AbortSignal.timeout(timeoutMs) });
  if (!response.ok) throw new Error("jaeger HTTP " + response.status);
  return summarize(await response.json(), targeted ? params : undefined).slice(0, params.limit);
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
  logs?: Array<{ fields: Array<{ key: string; value: unknown }> }>;
  processID?: string;
}

function tagValue(span: RawSpan, key: string): unknown {
  return span.tags?.find((t) => t.key === key)?.value;
}

function toSpan(span: RawSpan, processes?: Record<string, { serviceName: string }>): SpanSummary {
  const parent = span.references?.find((r) => r.refType === "CHILD_OF")?.spanID ?? null;
  const status = tagValue(span, "otel.status_code");
  const httpStatus = tagValue(span, "http.response.status_code") ?? tagValue(span, "http.status_code");
  const grpcStatus = tagValue(span, "rpc.response.status_code") ?? tagValue(span, "rpc.grpc.status_code");
  const grpcFailed = typeof grpcStatus === "number" ? grpcStatus > 0 :
    typeof grpcStatus === "string" && /^(?:[1-9]\d*|[A-Z_]+)$/i.test(grpcStatus) && grpcStatus.toUpperCase() !== "OK";
  const error = tagValue(span, "error") === true || status === "ERROR" || Number(httpStatus) >= 500 ||
    grpcFailed;
  const kind = tagValue(span, "span.kind");
  const rpcSystem = tagValue(span, "rpc.system.name") ?? tagValue(span, "rpc.system");
  const dbSystem = tagValue(span, "db.system.name") ?? tagValue(span, "db.system");
  const isPostgres = dbSystem === "postgresql" || dbSystem === "postgres";
  const statement = tagValue(span, "db.query.text") ?? tagValue(span, "db.statement");
  // Extract only a schema-qualified relation from an instrumented PostgreSQL statement. Never return SQL.
  const relation = isPostgres && typeof statement === "string" ?
    /\b(?:FROM|UPDATE|INTO)\s+([a-z_][a-z0-9_]*\.[a-z_][a-z0-9_]*)\b/i.exec(statement.slice(0, 1000))?.[1] : undefined;
  const dbErrors = isPostgres && error ? [tagValue(span, "otel.status_description"), tagValue(span, "db.response.status_code"),
    tagValue(span, "error.type"), ...(span.logs ?? []).flatMap((log) => log.fields.filter((field) => field.key === "exception.message").map((field) => field.value))]
    .filter((value): value is string => typeof value === "string").join("\n") : "";
  const lockSignal = /\b55P03\b|lock timeout|could not obtain lock/i.test(dbErrors) ? "lock_timeout" :
    /\b40P01\b|deadlock detected/i.test(dbErrors) ? "deadlock" : undefined;
  return {
    spanId: span.spanID,
    parentSpanId: parent,
    operation: span.operationName,
    service: String(tagValue(span, "service.name") ?? processes?.[span.processID ?? ""]?.serviceName ?? ""),
    durationMs: Math.round(span.duration / 1000),
    startTimeMs: span.startTime / 1000,
    error,
    statusCode: grpcStatus !== undefined ? String(grpcStatus) : httpStatus === undefined ? null : String(httpStatus),
    spanKind: typeof kind === "string" ? kind.toLowerCase() : null,
    ...(typeof rpcSystem === "string" ? { rpcSystem } : {}),
    ...(relation === undefined ? {} : { dbRelation: relation }),
    ...(lockSignal === undefined ? {} : { dbLockSignal: lockSignal }),
  };
}

function summarize(json: unknown, filter?: Parameters<typeof findTraces>[2]): TraceSummary[] {
  const data = (json as { data?: Array<{ traceID: string; spans?: RawSpan[]; processes?: Record<string, { serviceName: string }> }> }).data ?? [];
  return data.flatMap((trace) => {
    const spans = trace.spans ?? [];
    const services = [
      ...new Set(spans.map((s) => String(tagValue(s, "service.name") ?? trace.processes?.[s.processID ?? ""]?.serviceName ?? ""))),
    ].filter((s) => s !== "");
    const normalized = spans.map((span) => toSpan(span, trace.processes));
    const matches = filter === undefined ? null : normalized.filter((span) => span.service === filter.service &&
      span.startTimeMs >= Date.parse(filter.startIso) && span.startTimeMs <= Date.parse(filter.endIso) &&
      (filter.operation === undefined || span.operation === filter.operation) &&
      (filter.spanKind === undefined || span.spanKind === filter.spanKind) &&
      (filter.status === undefined || span.error === (filter.status === "error")) &&
      span.durationMs >= (filter.minDurationMs ?? 0) && span.durationMs <= (filter.maxDurationMs ?? Infinity));
    if (matches?.length === 0) return [];
    const error = normalized.some((span) => span.error);
    const start = spans.length > 0 ? Math.min(...spans.map((s) => s.startTime)) : 0;
    const duration = spans.length > 0 ? Math.max(...spans.map((s) => s.duration)) : 0;
    return [{ traceId: trace.traceID, services, durationMs: Math.round(duration / 1000), error,
      startTimeMs: Math.round(start / 1000), ...(matches === null ? {} : { matchingSpanCount: matches.length }) }];
  });
}
