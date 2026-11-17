import { describe, expect, it } from "vitest";
import { normalizeAlertmanager } from "../../src/api/server.js";
import type { ServicesConfig } from "../../src/config.js";

const services: ServicesConfig = {
  version: 1,
  environment: "lab",
  registryStatus: "configured_unverified",
  services: [
    {
      id: "product-catalog", environment: "lab", aliases: [], dependencies: [], repositoryId: "otel-demo",
      sourceRoot: "vendor/opentelemetry-demo/src/product-catalog", allowedCodePaths: ["src/product-catalog"],
      telemetryServiceName: "product-catalog", logIndexPattern: "otel-logs-*", metricTemplateIds: [],
      allowedDatabaseViews: [], allowedConfigKeys: [], notificationChatId: null, telemetryVerified: true,
    },
  ],
};

const now = new Date("2026-11-17T08:10:00.000Z");

describe("Alertmanager 归一化", () => {
  it("逐条解析，未知服务被拒绝", () => {
    const result = normalizeAlertmanager(
      {
        receiver: "piops",
        alerts: [
          { status: "firing", labels: { service: "product-catalog", severity: "critical", alertname: "X" }, annotations: { summary: "商品详情失败" }, startsAt: "2026-11-17T08:00:00.000Z", fingerprint: "fp-1" },
          { status: "firing", labels: { service: "ghost" }, annotations: {}, startsAt: "2026-11-17T08:00:00.000Z" },
        ],
      },
      services,
      now,
    );
    expect(result.accepted).toHaveLength(1);
    expect(result.rejected).toEqual([{ index: 1, reason: "unknown service: ghost" }]);
    expect(result.accepted[0]).toMatchObject({ source: "alertmanager", service: "product-catalog", severity: "critical" });
    expect(result.accepted[0]?.window.end).toBe(now.toISOString());
  });

  it("resolved 告警的窗口止于 endsAt", () => {
    const result = normalizeAlertmanager(
      {
        alerts: [
          {
            status: "resolved",
            labels: { service: "product-catalog" },
            annotations: { summary: "恢复" },
            startsAt: "2026-11-17T07:00:00.000Z",
            endsAt: "2026-11-17T07:30:00.000Z",
            fingerprint: "fp-2",
          },
        ],
      },
      services,
      now,
    );
    expect(result.accepted[0]?.externalAlert).toMatchObject({ status: "resolved", endsAt: "2026-11-17T07:30:00.000Z" });
    expect(result.accepted[0]?.window.end).toBe("2026-11-17T07:30:00.000Z");
  });

  it("非法 startsAt 被拒绝而不是猜时间", () => {
    const result = normalizeAlertmanager(
      { alerts: [{ status: "firing", labels: { service: "product-catalog" }, annotations: {}, startsAt: "not-a-date", fingerprint: "fp-3" }] },
      services,
      now,
    );
    expect(result.accepted).toHaveLength(0);
    expect(result.rejected[0]?.reason).toBe("invalid startsAt");
  });

  it("过长的告警窗口被钳制到 30 分钟（而不是拒绝）", () => {
    const result = normalizeAlertmanager(
      { alerts: [{ status: "firing", labels: { service: "product-catalog" }, annotations: {}, startsAt: "2026-11-17T06:00:00.000Z", fingerprint: "fp-4" }] },
      services,
      now,
    );
    expect(result.accepted).toHaveLength(1);
    const spanMinutes = (Date.parse(result.accepted[0]!.window.end) - Date.parse(result.accepted[0]!.window.start)) / 60_000;
    expect(spanMinutes).toBeLessThanOrEqual(30);
  });
});
