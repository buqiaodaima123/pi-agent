import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { searchLogs } from "../../src/adapters/opensearch.js";
import { queryMetric } from "../../src/adapters/prometheus.js";
import { listServices } from "../../src/adapters/jaeger.js";
import type { TelemetryMapping } from "../../src/config.js";

/**
 * 契约测试：用固定版本真实后端验证字段映射（规格 §18.2）。
 * 后端不可达时显式跳过，不用 mock 冒充接入成功。
 */
const mapping = JSON.parse(readFileSync("config/telemetry-mapping.json", "utf8")) as TelemetryMapping;
const prometheus = process.env["PROMETHEUS_URL"] ?? "http://127.0.0.1:9090";
const opensearch = process.env["OPENSEARCH_URL"] ?? "http://127.0.0.1:9200";
const jaeger = process.env["JAEGER_URL"] ?? "http://127.0.0.1:16686";

async function reachable(url: string): Promise<boolean> {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(3_000) });
    return res.status < 500;
  } catch {
    return false;
  }
}

// 必须在 describe 收集前完成探测，否则 skipIf 会以初始 false 求值
const [promOk, osOk, jaegerOk] = await Promise.all([
  reachable(prometheus + "/-/healthy"),
  reachable(opensearch + "/"),
  reachable(jaeger + "/jaeger/ui/api/services"),
]);

describe("telemetry mapping", () => {
  it("字段映射已标记为 verified", () => {
    expect(mapping.verified).toBe(true);
    expect(mapping.sources.opensearch.fields.traceId).toBe("traceId");
    expect(mapping.sources.jaeger).toMatchObject({ basePath: "/jaeger/ui" });
  });
});

describe("prometheus 契约", () => {
  it.skipIf(!promOk)("查询返回样本且单位来自模板", async () => {
    const result = await queryMetric(prometheus, mapping, "http_request_rate", "frontend");
    expect(result.unit).toBe("requests/second");
    expect(Array.isArray(result.samples)).toBe(true);
    if (result.samples.length > 0) {
      expect(result.samples[0]?.labels["service_name"]).toBe("frontend");
    }
  }, 15_000);

  it("未知模板被拒绝", async () => {
    await expect(queryMetric(prometheus, mapping, "not_a_template" as never, "frontend")).rejects.toThrow(/DATA_NOT_READY/);
  });
});

describe("opensearch 契约", () => {
  it.skipIf(!osOk)("按服务+时间窗检索，命中字段与 mapping 一致", async () => {
    const now = new Date();
    const result = await searchLogs(opensearch, mapping, {
      service: "product-catalog",
      start: new Date(now.getTime() - 30 * 60_000).toISOString(),
      end: now.toISOString(),
      limit: 5,
    });
    expect(result.indexPattern).toBe("otel-logs-*");
    for (const hit of result.hits) {
      expect(hit.timestamp).toMatch(/^\d{4}-\d{2}-\d{2}T/);
      expect(typeof hit.body).toBe("string");
    }
  }, 15_000);
});

describe("jaeger 契约", () => {
  it.skipIf(!jaegerOk)("服务列表包含已接入的服务", async () => {
    const services = await listServices(jaeger, mapping.sources.jaeger);
    expect(services.length).toBeGreaterThan(0);
    expect(services).toContain("product-catalog");
  }, 15_000);
});
