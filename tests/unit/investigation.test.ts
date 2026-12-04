import { describe, expect, it } from "vitest";
import { changeHypotheses, emptyInvestigation, hypothesisStatus, mechanismEvidence, type InvestigationState } from "../../src/domain/investigation.js";
import { validateDiagnosis, type Diagnosis } from "../../src/domain/diagnosis.js";
import type { Evidence } from "../../src/domain/evidence.js";
import { matchesDiagnosis } from "../../bench/evaluation.js";
import { CASES } from "../../lab/cases.js";

const window = { start: "2026-12-02T00:00:00Z", end: "2026-12-02T00:10:00Z" };
const services = ["checkout", "payment", "shipping"];

function fact(id: string, kind: Evidence["kind"], service: string, facts: unknown, tool = kind as string): Evidence {
  return {
    id, service, kind, tool, facts, runId: "run", attemptId: "attempt", toolCallId: "call-" + id,
    environment: "lab", observedAt: window.end, collectedAt: window.end, temporalScope: "incident_window", window,
    source: { backend: kind, queryHash: id }, summary: id, rawRef: id, contentHash: id, truncated: false,
  };
}

function paymentState(evidence: Evidence[]): InvestigationState {
  const start = changeHypotheses(emptyInvestigation, [
    { action: "create", service: "payment", mechanism: "dependency_unavailable", claim: "支付服务不可达" },
  ], services, []);
  return { ...start, probes: evidence.map((item) => ({
    callId: item.toolCallId, hypothesisId: "H1", question: "支付接口是否返回不可用", status: "ok",
    tool: item.tool, evidenceIds: [item.id],
  })) };
}

const draft: Diagnosis = {
  schemaVersion: "1", verdict: "diagnosed", summary: "支付不可达导致下单失败", affectedServices: ["checkout", "payment"],
  rootCause: { hypothesisId: "H1", service: "payment", mechanism: "dependency_unavailable", explanation: "支付连接拒绝", evidenceIds: ["log", "trace"] },
  findings: [{ statement: "日志记录连接拒绝", assessment: "observed", evidenceIds: ["log"] }],
  alternatives: [], nextActions: [], missingEvidence: [],
};
const context = { runId: "run", environment: "lab", window, allowedServices: services };

describe("诊断假设与证据", () => {
  const log = fact("log", "log", "checkout", { hits: [{ body: "payment connection refused" }] });
  const trace = fact("trace", "trace", "checkout", { spans: [
    { spanId: "p", operation: "PaymentService/Charge", service: "checkout", durationMs: 1000, error: true, statusCode: "14" },
  ] });
  const refutation = fact("refute", "metric", "payment", { metric: "http_error_rate", max: 0 });

  it("未处理反证阻止根因，晚于反证的独立直接证据可以解除", () => {
    const evidence = [log, refutation, trace];
    const challenged = changeHypotheses(paymentState(evidence), [
      { action: "assess", id: "H1", evidenceId: log.id, relation: "supports", reason: "支付连接被拒绝" },
      { action: "assess", id: "H1", evidenceId: refutation.id, relation: "refutes", reason: "支付错误率与失败日志不一致" },
      { action: "assess", id: "H1", evidenceId: trace.id, relation: "supports", reason: "失败请求同一时段的客户端 span 返回 UNAVAILABLE" },
    ], services, evidence);
    expect(hypothesisStatus(challenged.hypotheses[0]!)).toBe("challenged");
    expect(validateDiagnosis(draft, { ...context, evidence, investigation: challenged }).issues.map((issue) => issue.keyword)).toContain("refutation");
    expect(() => changeHypotheses(challenged, [
      { action: "resolve_refutation", id: "H1", evidenceId: refutation.id, resolutionEvidenceId: log.id, reason: "这是更早的日志，无法解除" },
    ], services, evidence)).toThrow(/更晚/);
    const resolved = changeHypotheses(challenged, [
      { action: "resolve_refutation", id: "H1", evidenceId: refutation.id, resolutionEvidenceId: trace.id, reason: "支付客户端连接失败时请求未到达服务端" },
    ], services, evidence);
    expect(hypothesisStatus(resolved.hypotheses[0]!)).toBe("supported");
    expect(validateDiagnosis(draft, { ...context, evidence, investigation: resolved }).ok).toBe(true);
    expect(resolved.hypotheses[0]?.assessments.find((entry) => entry.evidenceId === refutation.id)?.resolution?.evidenceId).toBe(trace.id);
  });

  it("错误机制、未审查结果、无关证据和伪造假设都不能通过", () => {
    const normalLog = fact("log", "log", "checkout", { hits: [{ body: "payment request received" }] });
    const release = fact("trace", "deployment", "payment", { deployment: { dirty: false } });
    const outside = fact("outside", "metric", "shipping", { metric: "http_error_rate", max: 0 });
    const evidence = [normalLog, release, outside];
    const state = paymentState(evidence);
    expect(() => changeHypotheses(state, [
      { action: "assess", id: "H1", evidenceId: outside.id, relation: "refutes", reason: "配送错误率为零" },
    ], services, evidence)).toThrow(/涉及假设服务/);
    const linked = changeHypotheses(state, [
      { action: "assess", id: "H1", evidenceId: normalLog.id, relation: "supports", reason: "日志含支付字样" },
      { action: "assess", id: "H1", evidenceId: release.id, relation: "supports", reason: "支付有部署记录" },
    ], services, evidence);
    const result = validateDiagnosis(draft, { ...context, evidence, investigation: linked });
    expect(result.issues.map((issue) => issue.keyword)).toEqual(expect.arrayContaining(["unreviewed", "mechanism"]));
    expect(validateDiagnosis({ ...draft, rootCause: { ...draft.rootCause, hypothesisId: "H2" } },
      { ...context, evidence, investigation: linked }).issues.map((issue) => issue.keyword)).toContain("hypothesis");
    expect(validateDiagnosis({ ...draft, rootCause: { ...draft.rootCause, mechanism: "database_lock" } },
      { ...context, evidence, investigation: linked }).issues.map((issue) => issue.keyword)).toContain("hypothesis");
  });

  it("延迟告警中耗时很长的成功链路不能证明没有异常", () => {
    const slow = fact("slow", "trace", "checkout", { traces: [{ error: false, durationMs: 10_000 }, { error: false, durationMs: 12_000 }] }, "find_traces");
    expect(validateDiagnosis({ ...draft, verdict: "no_anomaly", rootCause: null,
      findings: [{ statement: "调用链成功完成", assessment: "observed", evidenceIds: [slow.id] }] },
    { ...context, primaryService: "checkout", latencyConcern: true, evidence: [slow] }).ok).toBe(false);
  });

  it("调用方携带支付连接错误，不将调用方直接当成不可达服务", () => {
    expect(mechanismEvidence({ service: "payment", mechanism: "dependency_unavailable" }, log)).toBe("direct");
    expect(mechanismEvidence({ service: "checkout", mechanism: "dependency_unavailable" }, log)).toBe("context");
    expect(mechanismEvidence({ service: "checkout", mechanism: "dependency_unavailable" }, trace)).not.toBe("direct");
  });
});

describe("Eval 根因评分", () => {
  it("要求三个维度同时命中，所有已定位的夹具均提供根因服务", () => {
    const example = CASES.T01!;
    const correct = { verdict: "diagnosed", mechanism: "dependency_unavailable", service: "payment" };
    expect(matchesDiagnosis(example, correct)).toBe(true);
    expect(matchesDiagnosis(example, { ...correct, service: "shipping" })).toBe(false);
    expect(matchesDiagnosis(example, { ...correct, service: null })).toBe(false);
    expect(matchesDiagnosis(example, { ...correct, mechanism: "dependency_latency" })).toBe(false);
    for (const spec of Object.values(CASES).filter((item) => item.goldVerdict === "diagnosed")) {
      expect(spec.goldRootService, spec.id).toBeTruthy();
    }
  });
});
