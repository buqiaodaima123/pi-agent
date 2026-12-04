import { describe, expect, it, vi } from "vitest";
import { auditHypotheses, DiagnosisProgress } from "../../src/agent/evidence-harness.js";
import { assessBenchmarkEvidence } from "../../bench/evidence-labels.js";
import { CASES } from "../../lab/cases.js";
import { summarizeDiagnosisReview, validateDiagnosis, type Diagnosis, type DiagnosisContext } from "../../src/domain/diagnosis.js";
import type { Evidence } from "../../src/domain/evidence.js";
import { changeHypotheses, mechanismEvidence, type InvestigationState } from "../../src/domain/investigation.js";
import { verifiedSpanTiming } from "../../src/tools/traces.js";
import { getTrace, type JaegerMapping } from "../../src/adapters/jaeger.js";

const window = { start: "2026-12-02T00:00:00.001Z", end: "2026-12-02T00:01:00.987Z" };
const item = (id: string, kind: Evidence["kind"], backend: string, facts: unknown): Evidence => ({
  id, kind, service: "product-catalog", runId: "run", attemptId: "attempt", toolCallId: "tool-" + id, tool: backend,
  environment: "lab", observedAt: window.end, collectedAt: window.end, temporalScope: "incident_window", window,
  source: { backend, queryHash: id, ...(kind === "code" ? { revision: CASES.T05!.patchSha } : {}) },
  summary: id, facts, rawRef: "evidence/" + id, contentHash: id, truncated: false,
});
const log = item("log", "log", "opensearch", { hits: [{ body: "get product failed", attributes: { error: "column p.marketing_title does not exist (42703)" } }] });
const code = item("code", "code", "git", { text: "SELECT p.marketing_title FROM catalog.products p" });
const background = item("deployment", "deployment", "deployments", {});
const scope: DiagnosisContext = { runId: "run", environment: "lab", allowedServices: ["product-catalog"], window, evidence: [log, code, background] };
const state: InvestigationState = { hypotheses: [{ id: "H1", service: "product-catalog", mechanism: "schema_code_mismatch", claim: "当前代码读列失败",
  revision: 1, assessments: [] }], probes: [{ callId: "log", tool: "search_logs", hypothesisId: "H1", question: "是否缺列", status: "ok", evidenceIds: [log.id, background.id] },
  { callId: "code", tool: "search_code", hypothesisId: "H1", question: "部署代码是否查询此列", status: "ok", evidenceIds: [code.id] }] };
const index = new Map(scope.evidence.map((it) => [it.id, it]));
const verified = changeHypotheses(state, [
  { action: "assess", id: "H1", evidenceId: log.id, relation: "supports", reason: "运行日志记录缺列" },
  { action: "assess", id: "H1", evidenceId: code.id, relation: "supports", reason: "同列版本代码" },
  { action: "assess", id: "H1", evidenceId: background.id, relation: "context", reason: "部署时间为背景" },
], scope.allowedServices, scope.evidence);

const draft: Diagnosis = { schemaVersion: "1", verdict: "diagnosed", summary: "商品详情读取缺列", affectedServices: ["product-catalog"],
  rootCause: { hypothesisId: "H1", service: "product-catalog", mechanism: "schema_code_mismatch", explanation: "运行日志和部署源码同列", evidenceIds: [log.id, code.id] },
  findings: [{ statement: "运行日志记录缺列", assessment: "observed", evidenceIds: [log.id] }], alternatives: [], missingEvidence: [], nextActions: [] };

describe("诊断审核前移", () => {
  it("把同列的已存证据提示为待核对，显式关联后才与最终审核一同通过", () => {
    const [before] = auditHypotheses(state, index, scope);
    expect(before).toMatchObject({ ready: false, pending: [log.id, background.id, code.id], possiblePairs: [[log.id, code.id]], support: [] });
    expect(validateDiagnosis(draft, { ...scope, investigation: state }).ok).toBe(false);
    expect(auditHypotheses(verified, index, scope)[0]).toMatchObject({ ready: true, readyPairs: [[log.id, code.id]], pending: [] });
    expect(validateDiagnosis(draft, { ...scope, investigation: verified }).ok).toBe(true);
  });

  it("暂无法判断仍阻塞审核，已有反证不能改为无关", () => {
    const base = (relation: "undetermined" | "refutes") => changeHypotheses(state, [{ action: "assess", id: "H1",
      evidenceId: log.id, relation, reason: "需验证是否同一触发路径" }], scope.allowedServices, scope.evidence);
    expect(auditHypotheses(base("undetermined"), index, scope)[0]?.pending).toContain(log.id);
    expect(() => changeHypotheses(base("refutes"), [{ action: "assess", id: "H1", evidenceId: log.id,
      relation: "irrelevant", reason: "试图清除反证" }], scope.allowedServices, scope.evidence)).toThrow();
    expect(auditHypotheses(base("refutes"), index, scope)[0]).toMatchObject({ ready: false, refutations: [log.id] });
  });

  it("独立评分保留通过审核和根因正确之间的差异", () => {
    const good = assessBenchmarkEvidence(CASES.T05!, scope.evidence, draft, verified, [], window);
    expect(good).toMatchObject({ acquiredRoles: 2, correctlyLinked: [log.id, code.id], independentlyCorroborated: true, unsupportedConclusion: false });
    const onlyLog = { ...draft, rootCause: { ...draft.rootCause!, evidenceIds: [log.id] } };
    expect(assessBenchmarkEvidence(CASES.T05!, scope.evidence, onlyLog, verified, [], window)).toMatchObject({ unsupportedConclusion: true });
    const failedFindings = { ...draft, findings: [] };
    expect(summarizeDiagnosisReview(failedFindings, validateDiagnosis(failedFindings, { ...scope, investigation: verified })))
      .toMatchObject({ rootReady: true, passed: false });
  });
});

describe("诊断进展与安全证据", () => {
  it("两轮重复探索后仅限制额外宽泛查询，真实关联消除停滞", () => {
    const tracker = new DiagnosisProgress(true);
    const initial = auditHypotheses(state, index, scope);
    expect(tracker.complete(initial, state, index, true).newEvidence).toEqual([log.id, code.id]);
    tracker.complete(initial, state, index, true);
    expect(tracker.complete(initial, state, index, true).stalledRounds).toBe(2);
    expect(tracker.blockExploration("search_logs", {})).toBeUndefined();
    expect(tracker.blockExploration("find_traces", {})).toMatch(/^LOW_INFORMATION/);
    expect(tracker.blockExploration("search_logs", { text: "42703" })).toBeUndefined();
    expect(tracker.complete(auditHypotheses(verified, index, scope), verified, index, true)).toMatchObject({ stalledRounds: 0 });
  });

  it("后台源可信的局部自耗时经展示裁剪仍可用，隐藏子跨度阻止归因", () => {
    const parent = { spanId: "a", parentSpanId: null, startTimeMs: 0, durationMs: 10_000, service: "shipping", operation: "ship", error: false };
    const child = { spanId: "b", parentSpanId: "a", startTimeMs: 1, durationMs: 8_000, service: "other", operation: "call", error: false };
    expect(verifiedSpanTiming([parent, child], [parent])).toEqual([]);
    expect(verifiedSpanTiming([parent, child], [parent, child])[0]).toEqual({ spanId: "a", selfTimeMs: 2_000 });
    const fact = { ...item("trace", "trace", "jaeger", { spans: [parent], verifiedSpanTiming: verifiedSpanTiming([parent], [parent]) }), service: "shipping", truncated: true };
    expect(mechanismEvidence({ service: "shipping", mechanism: "dependency_latency" }, fact)).toBe("direct");
    const missing = { ...fact, facts: { spans: [parent], verifiedSpanTiming: verifiedSpanTiming([parent, child], [parent]) } };
    expect(mechanismEvidence({ service: "shipping", mechanism: "dependency_latency" }, missing)).toBe("context");
  });

  it("保留 Jaeger 中新版文本和旧版数字 gRPC 状态码", async () => {
    const span = (spanID: string, key: string, value: string | number) => ({ spanID, operationName: "PaymentService/Charge",
      startTime: 1_000, duration: 2_000, tags: [{ key, value }, { key: "service.name", value: "checkout" }] });
    vi.stubGlobal("fetch", async () => Response.json({ data: [{ traceID: "trace", spans: [
      span("new", "rpc.response.status_code", "UNAVAILABLE"), span("old", "rpc.grpc.status_code", 14),
      span("ok", "rpc.response.status_code", "OK"),
    ] }] }));
    try {
      const trace = await getTrace("http://127.0.0.1:16686", { basePath: "/jaeger/ui" } as JaegerMapping, "trace");
      expect(trace.spans.map(({ statusCode, error }) => [statusCode, error])).toEqual([["UNAVAILABLE", true], ["14", true], ["OK", false]]);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
