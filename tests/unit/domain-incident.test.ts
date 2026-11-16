import { describe, expect, it } from "vitest";
import {
  episodeKey,
  incidentKey,
  receiptKey,
  sortedLabelsHash,
  validateIncidentInput,
  type IncidentInput,
} from "../../src/domain/incident.js";

function baseInput(overrides: Partial<IncidentInput> = {}): IncidentInput {
  return {
    schemaVersion: "1",
    source: "alertmanager",
    sourceEventId: "evt-1",
    environment: "lab",
    service: "checkout",
    symptom: "结算失败",
    severity: "critical",
    observedAt: "2026-11-16T12:10:00.000Z",
    window: { start: "2026-11-16T12:00:00.000Z", end: "2026-11-16T12:10:00.000Z" },
    labels: { alertname: "HighErrorRate", receiver: "piops" },
    traceIds: [],
    externalAlert: {
      fingerprint: "fp-1",
      startsAt: "2026-11-16T12:00:00.000Z",
      status: "firing",
    },
    ...overrides,
  };
}

describe("incident input 校验", () => {
  it("接受合法告警输入", () => {
    const result = validateIncidentInput(baseInput());
    expect(result.ok).toBe(true);
  });

  it("拒绝非 lab 环境与超过 30 分钟的告警窗口", () => {
    const envResult = validateIncidentInput({ ...baseInput(), environment: "prod" });
    expect(envResult.ok).toBe(false);

    const windowResult = validateIncidentInput(
      baseInput({
        window: { start: "2026-11-16T11:00:00.000Z", end: "2026-11-16T12:10:00.000Z" },
      }),
    );
    expect(windowResult.ok).toBe(false);
  });

  it("拒绝 end 早于 start", () => {
    const result = validateIncidentInput(
      baseInput({ window: { start: "2026-11-16T12:10:00.000Z", end: "2026-11-16T12:00:00.000Z" } }),
    );
    expect(result.ok).toBe(false);
  });
});

describe("去重键", () => {
  it("labels 顺序不影响 fingerprint 回退值", () => {
    expect(sortedLabelsHash({ b: "2", a: "1" })).toBe(sortedLabelsHash({ a: "1", b: "2" }));
  });

  it("新的 startsAt 视为新 episode，旧的重复投递保持同一 key", () => {
    const first = baseInput();
    const repeated = baseInput();
    const newIncident = baseInput({
      externalAlert: { fingerprint: "fp-1", startsAt: "2026-11-16T13:00:00.000Z", status: "firing" },
    });
    expect(episodeKey(repeated)).toBe(episodeKey(first));
    expect(episodeKey(newIncident)).not.toBe(episodeKey(first));
  });

  it("resolved 的 receipt key 与 firing 不同", () => {
    const firing = baseInput();
    const resolved = baseInput({
      externalAlert: { fingerprint: "fp-1", startsAt: "2026-11-16T12:00:00.000Z", endsAt: "2026-11-16T12:05:00.000Z", status: "resolved" },
    });
    expect(receiptKey(firing)).not.toBe(receiptKey(resolved));
  });

  it("incident key 含服务与窗口", () => {
    expect(incidentKey(baseInput())).toContain("checkout");
    expect(incidentKey(baseInput())).not.toBe(incidentKey(baseInput({ service: "payment" })));
  });
});
