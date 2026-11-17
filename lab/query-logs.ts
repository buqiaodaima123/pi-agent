import { join } from "node:path";

/**
 * 原型级日志查询：按服务 + 时间窗查询 OpenSearch（未来 search_logs 工具的基础）。
 * 用法：node --import tsx lab/query-logs.ts <service> [minutes]
 */
const base = process.env["OPENSEARCH_URL"] ?? "http://127.0.0.1:9200";
const service = process.argv[2] ?? "product-catalog";
const minutes = Number(process.argv[3] ?? "15");
const size = Number(process.argv[4] ?? "10");
const text = process.argv[5];

const body = {
  size,
  sort: [{ "@timestamp": "desc" }],
  query: {
    bool: {
      filter: [
        { term: { "resource.service.name.keyword": service } },
        { range: { "@timestamp": { gte: "now-" + minutes + "m" } } },
        ...(text === undefined ? [] : [{ match_phrase: { body: text } }]),
      ],
    },
  },
  _source: ["@timestamp", "body", "severity.text", "traceId", "spanId", "attributes"],
};

const response = await fetch(base + "/otel-logs*/_search", {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify(body),
  signal: AbortSignal.timeout(8_000),
});
const json = (await response.json()) as {
  hits?: { total?: { value: number }; hits?: Array<{ _source: Record<string, unknown> }> };
};
const total = json.hits?.total?.value ?? 0;
console.log("total=" + total + " service=" + service + " window=" + minutes + "m");
for (const hit of json.hits?.hits ?? []) {
  const s = hit._source;
  console.log(JSON.stringify({ ts: s["@timestamp"], sev: (s["severity"] as { text?: string } | undefined)?.text, trace: s["traceId"], body: String(s["body"]).slice(0, 160), attrs: s["attributes"] }));
}
