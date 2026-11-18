import { randomUUID } from "node:crypto";

/** 5 分钟演示：发起一次演示排查并打印事件号。用法：node --import tsx scripts/demo.ts [service] */
try {
  process.loadEnvFile();
} catch {
  /* 使用进程环境变量 */
}

const service = process.argv[2] ?? "product-catalog";
const base = process.env["PIOPS_API_URL"] ?? "http://127.0.0.1:3000";
const token = process.env["API_BEARER_TOKEN"] ?? "";
if (token === "") {
  console.error("缺少 API_BEARER_TOKEN");
  process.exit(1);
}

const now = new Date();
const body = {
  schemaVersion: "1",
  source: "manual",
  sourceEventId: "demo-" + randomUUID(),
  environment: "lab",
  service,
  symptom: "演示：商品详情请求失败",
  severity: "warning",
  observedAt: now.toISOString(),
  window: { start: new Date(now.getTime() - 10 * 60_000).toISOString(), end: now.toISOString() },
  labels: { demo: "true" },
  traceIds: [],
};

const res = await fetch(base + "/v1/incidents", {
  method: "POST",
  headers: { "content-type": "application/json", authorization: "Bearer " + token, "idempotency-key": "demo-" + randomUUID() },
  body: JSON.stringify(body),
});
const json = (await res.json()) as { incidentId?: string; runId?: string; error?: string };
console.log(JSON.stringify({ status: res.status, ...json }, null, 2));
if (json.incidentId !== undefined) console.log("查看结论：node --import tsx scripts/incident-show.ts " + json.incidentId);
