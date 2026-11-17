import { describe, expect, it } from "vitest";
import { validateDiagnosis, type Diagnosis, type DiagnosisContext } from "../../src/domain/diagnosis.js";
import type { Evidence, EvidenceKind } from "../../src/domain/evidence.js";

function evidence(id: string, kind: EvidenceKind, service = "product-catalog"): Evidence {
  return {
    id,
    runId: "run-1",
    attemptId: "attempt-1",
    toolCallId: "call-" + id,
    tool: "query_logs",
    kind,
    service,
    environment: "lab",
    observedAt: "2026-11-16T12:05:00.000Z",
    collectedAt: "2026-11-16T12:05:01.000Z",
    temporalScope: "incident_window",
    window: { start: "2026-11-16T12:00:00.000Z", end: "2026-11-16T12:10:00.000Z" },
    source: { backend: "opensearch", queryHash: "q-" + id },
    summary: "summary " + id,
    facts: {},
    rawRef: "/v1/evidence/" + id,
    contentHash: "hash-" + id,
    truncated: false,
  };
}

const ctx = (evidenceList: Evidence[]): DiagnosisContext => ({
  runId: "run-1",
  environment: "lab",
  window: { start: "2026-11-16T12:00:00.000Z", end: "2026-11-16T12:10:00.000Z" },
  allowedServices: ["checkout", "product-catalog"],
  evidence: evidenceList,
});

function baseDiagnosis(overrides: Partial<Diagnosis> = {}): Diagnosis {
  return {
    schemaVersion: "1",
    verdict: "diagnosed",
    summary: "商品服务代码读取了未迁移的列",
    affectedServices: ["product-catalog"],
    rootCause: {
      service: "product-catalog",
      mechanism: "schema_code_mismatch",
      explanation: "部署版本读取 display_name，但该列在 schema 中不存在",
      evidenceIds: ["e1", "e2"],
    },
    findings: [{ statement: "运行日志出现缺列错误", assessment: "observed", evidenceIds: ["e1"] }],
    alternatives: [],
    missingEvidence: [],
    nextActions: [{ action: "核对并执行迁移", rationale: "列缺失导致查询失败", evidenceIds: ["e2"], requiresHuman: true }],
    ...overrides,
  };
}

describe("diagnosis 校验", () => {
  it("两类互补证据的根因通过", () => {
    const result = validateDiagnosis(baseDiagnosis(), ctx([evidence("e1", "log"), evidence("e2", "database")]));
    expect(result.ok).toBe(true);
  });

  it("只有一条证据时拒绝", () => {
    const result = validateDiagnosis(
      baseDiagnosis({ rootCause: { service: "product-catalog", mechanism: "schema_code_mismatch", explanation: "x", evidenceIds: ["e1"] } }),
      ctx([evidence("e1", "log")]),
    );
    expect(result.ok).toBe(false);
    expect(result.issues.some((issue) => issue.keyword === "minItems")).toBe(true);
  });

  it("两类证据同源时拒绝（缺互补性）", () => {
    const result = validateDiagnosis(baseDiagnosis(), ctx([evidence("e1", "log"), evidence("e2", "log")]));
    expect(result.ok).toBe(false);
    expect(result.issues.some((issue) => issue.keyword === "complementary")).toBe(true);
  });

  it("引用不存在的证据时拒绝", () => {
    const result = validateDiagnosis(baseDiagnosis(), ctx([evidence("e1", "log")]));
    expect(result.ok).toBe(false);
    expect(result.issues.some((issue) => issue.keyword === "reference")).toBe(true);
  });

  it("inconclusive 不得同时给出根因", () => {
    const result = validateDiagnosis(baseDiagnosis({ verdict: "inconclusive" }), ctx([evidence("e1", "log"), evidence("e2", "database")]));
    expect(result.ok).toBe(false);
    expect(result.issues.some((issue) => issue.keyword === "forbidden")).toBe(true);
  });

  it("no_anomaly 必须引用窗口内指标或链路证据", () => {
    const withoutPositive = validateDiagnosis(
      baseDiagnosis({ verdict: "no_anomaly", rootCause: null, findings: [], nextActions: [] }),
      ctx([]),
    );
    expect(withoutPositive.ok).toBe(false);

    const withMetric = validateDiagnosis(
      baseDiagnosis({
        verdict: "no_anomaly",
        rootCause: null,
        findings: [{ statement: "窗口内请求成功率正常", assessment: "observed", evidenceIds: ["m1"] }],
        nextActions: [],
      }),
      ctx([evidence("m1", "metric")]),
    );
    expect(withMetric.ok).toBe(true);
  });

  it("只有 deployment + code 证据时拒绝（缺运行时证据）", () => {
    const result = validateDiagnosis(baseDiagnosis(), ctx([evidence("e1", "deployment"), evidence("e2", "code")]));
    expect(result.ok).toBe(false);
    expect(result.issues.some((issue) => issue.keyword === "runtime")).toBe(true);
  });

  it("证据服务越界时拒绝", () => {
    const result = validateDiagnosis(baseDiagnosis(), ctx([evidence("e1", "log", "payment"), evidence("e2", "database")]));
    expect(result.ok).toBe(false);
    expect(result.issues.some((issue) => issue.keyword === "scope")).toBe(true);
  });
});
