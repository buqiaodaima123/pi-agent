import type { TelemetryMapping } from "../config.js";

/** OpenSearch 只读适配：字段名来自 telemetry-mapping，不接受任意 DSL。 */
export interface LogQuery {
  readonly service: string;
  readonly start: string;
  readonly end: string;
  readonly severity?: string;
  readonly text?: string;
  readonly traceId?: string;
  readonly limit: number;
  readonly cursor?: string;
}

export interface LogHit {
  readonly timestamp: string;
  readonly severity: string | null;
  readonly body: string;
  readonly traceId: string | null;
  readonly spanId: string | null;
  readonly attributes: Record<string, unknown>;
}

export interface LogResult {
  readonly total: number;
  readonly hits: readonly LogHit[];
  readonly truncated: boolean;
  readonly queryHash: string;
  readonly indexPattern: string;
}

export async function searchLogs(
  baseUrl: string,
  mapping: TelemetryMapping,
  query: LogQuery,
  timeoutMs = 8_000,
): Promise<LogResult> {
  const f = mapping.sources.opensearch.fields;
  if (f.timestamp === null || f.serviceName === null || f.body === null) {
    throw new Error("DATA_NOT_READY: log field mapping not verified");
  }
  const filter: unknown[] = [
    { term: { [f.serviceName]: query.service } },
    { range: { [f.timestamp]: { gte: query.start, lte: query.end } } },
  ];
  if (query.severity !== undefined) filter.push({ term: { [f.severity ?? "severity.text"]: { value: query.severity, case_insensitive: true } } });
  if (query.traceId !== undefined) filter.push({ term: { [f.traceId ?? "traceId"]: query.traceId } });
  if (query.text !== undefined) {
    filter.push({
      multi_match: { query: query.text, fields: [f.body, "attributes.error"], type: "phrase" },
    });
  }

  const body = {
    size: Math.min(query.limit, 200),
    sort: [{ [f.timestamp]: "desc" }],
    query: { bool: { filter } },
    _source: [f.timestamp, f.body, f.severity, f.traceId, f.spanId, "attributes"],
    ...(query.cursor === undefined ? {} : { search_after: [query.cursor] }),
  };
  const index = mapping.sources.opensearch.indexPattern;
  const response = await fetch(baseUrl + "/" + index + "/_search", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (response.status === 404) throw new Error("DATA_NOT_READY: 查询的日志索引不存在");
  if (!response.ok) throw new Error("opensearch HTTP " + response.status);
  const json = (await response.json()) as {
    timed_out?: boolean;
    _shards?: { total?: number; failed?: number };
    hits?: { total?: { value: number }; hits?: Array<{ _source: Record<string, unknown>; sort?: unknown[] }> };
  };
  if (json.timed_out) throw new Error("opensearch query timed out");
  if (json._shards?.total === 0) throw new Error("DATA_NOT_READY: 没有日志分片可供查询");
  if ((json._shards?.failed ?? 0) > 0) throw new Error("opensearch shard query failed");
  const hits = (json.hits?.hits ?? []).map((hit) => {
    const s = hit._source;
    return {
      timestamp: String(s[f.timestamp as string] ?? ""),
      severity: (s["severity"] as { text?: string } | undefined)?.text ?? null,
      body: String(s[f.body as string] ?? ""),
      traceId: (s[f.traceId ?? "traceId"] as string | undefined) ?? null,
      spanId: (s[f.spanId ?? "spanId"] as string | undefined) ?? null,
      attributes: (s["attributes"] as Record<string, unknown> | undefined) ?? {},
    };
  });
  return {
    total: json.hits?.total?.value ?? 0,
    hits,
    truncated: (json.hits?.total?.value ?? 0) > hits.length,
    queryHash: hash(JSON.stringify(body)),
    indexPattern: mapping.sources.opensearch.indexPattern,
  };
}

function hash(text: string): string {
  let h = 0;
  for (let i = 0; i < text.length; i += 1) h = (Math.imul(31, h) + text.charCodeAt(i)) | 0;
  return (h >>> 0).toString(16).padStart(8, "0");
}
