import { describe, expect, it } from "vitest";
import { createReadServiceConfigTool } from "../../src/tools/config-reader.js";
import type { ServiceEntry } from "../../src/config.js";

const services: ServiceEntry[] = [
  {
    id: "checkout",
    environment: "lab",
    aliases: ["checkout"],
    dependencies: [],
    repositoryId: "otel-demo",
    sourceRoot: "vendor/opentelemetry-demo/src/checkout",
    allowedCodePaths: ["src/checkout"],
    telemetryServiceName: "checkout",
    logIndexPattern: "otel-logs-*",
    metricTemplateIds: ["http_error_rate"],
    allowedDatabaseViews: [],
    allowedConfigKeys: ["PAYMENT_ADDR"],
    notificationChatId: null,
    telemetryVerified: false,
  },
];

function makeTool(value: string | null) {
  return createReadServiceConfigTool({
    services,
    readConfigValue: async () => value,
    now: () => new Date("2026-11-16T12:00:00.000Z"),
  });
}

describe("read_service_config", () => {
  it("返回白名单键的真实值并带上观测时间", async () => {
    const tool = makeTool("payment:50051");
    const result = await tool.execute("call-1", { service: "checkout", key: "PAYMENT_ADDR" });
    expect(result.isError).toBeUndefined();
    expect(result.content[0]).toMatchObject({ type: "text", text: "checkout.PAYMENT_ADDR = payment:50051" });
    expect(result.details.snapshot?.observedAt).toBe("2026-11-16T12:00:00.000Z");
  });

  it("未登记的键返回 OUT_OF_SCOPE 错误，而不是空结果", async () => {
    const tool = makeTool("payment:50051");
    const result = await tool.execute("call-2", { service: "checkout", key: "DB_PASSWORD" });
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toContain("OUT_OF_SCOPE");
  });

  it("未知服务列出可选服务", async () => {
    const tool = makeTool("payment:50051");
    const result = await tool.execute("call-3", { service: "ghost", key: "PAYMENT_ADDR" });
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toContain("checkout");
  });

  it("已登记但无部署记录时返回 empty 而非 error", async () => {
    const tool = makeTool(null);
    const result = await tool.execute("call-4", { service: "checkout", key: "PAYMENT_ADDR" });
    expect(result.isError).toBeUndefined();
    expect(JSON.stringify(result.content)).toContain("empty");
  });
});
