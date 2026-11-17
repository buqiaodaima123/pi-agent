import { writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";

/**
 * 遥测源探针（规格 §8.1 / §19 G0）：
 * 只读取真实后端，把实测到的索引、字段、指标名、标签写入 work/lab/telemetry-probe.json，
 * 供人工确认后更新 config/telemetry-mapping.json。任何一步失败都显式记录，不用默认值顶替。
 */
const prometheus = process.env["PROMETHEUS_URL"] ?? "http://127.0.0.1:9090";
const opensearch = process.env["OPENSEARCH_URL"] ?? "http://127.0.0.1:9200";
const jaeger = process.env["JAEGER_URL"] ?? "http://127.0.0.1:16686";

type Check = { ok: boolean; detail: unknown; error?: string };

async function getJson(url: string, init?: RequestInit): Promise<Check> {
  try {
    const response = await fetch(url, { ...init, signal: AbortSignal.timeout(8_000) });
    const text = await response.text();
    const body = text.startsWith("{") || text.startsWith("[") ? JSON.parse(text) : text;
    return { ok: response.ok, detail: body };
  } catch (error) {
    return { ok: false, detail: null, error: (error as Error).message };
  }
}

const report: Record<string, Check> = {};

// Prometheus: 指标名 + 目标服务标签
report["prometheus.metricNames"] = await getJson(prometheus + "/api/v1/label/__name__/values");
report["prometheus.httpDurationSeries"] = await getJson(
  prometheus + "/api/v1/query?query=" + encodeURIComponent("http_server_request_duration_seconds_count"),
);

// OpenSearch: 索引、mapping、日志条数、样本
report["opensearch.indices"] = await getJson(opensearch + "/_cat/indices?h=index,docs.count&format=json");
report["opensearch.mapping"] = await getJson(opensearch + "/otel-logs*/_mapping");
report["opensearch.byService"] = await getJson(opensearch + "/otel-logs*/_search?size=0", {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ aggs: { services: { terms: { field: "resource.service.name.keyword", size: 20 } } }, size: 0 }),
});
report["opensearch.sampleByService"] = await getJson(opensearch + "/otel-logs*/_search?size=1", {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ query: { term: { "resource.service.name.keyword": "product-catalog" } } }),
});
report["opensearch.sample"] = await getJson(opensearch + "/otel-logs*/_search?size=1", {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ query: { match_all: {} }, sort: [{ "@timestamp": "desc" }] }),
});

// Jaeger: 服务与最近 trace（v2 的 base_path 是 /jaeger/ui）
report["jaeger.services"] = await getJson(jaeger + "/jaeger/ui/api/services");
report["jaeger.traces"] = await getJson(jaeger + "/jaeger/ui/api/traces?service=product-catalog&limit=1");

mkdirSync(join(process.cwd(), "work/lab"), { recursive: true });
const out = join(process.cwd(), "work/lab/telemetry-probe.json");
writeFileSync(out, JSON.stringify(report, null, 2) + "\n", "utf8");

for (const [key, value] of Object.entries(report)) {
  console.log((value.ok ? "[ok]   " : "[fail] ") + key + (value.ok ? "" : " -> " + (value.error ?? "non-2xx")));
}
console.log("written " + out);
if (Object.values(report).some((value) => !value.ok)) process.exitCode = 1;
