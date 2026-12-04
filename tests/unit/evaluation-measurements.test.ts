import { describe, expect, it } from "vitest";
import { measureEvidence, measureTools, type ToolCallRow } from "../../bench/measurements.js";
import { CASES } from "../../lab/cases.js";
import type { Diagnosis } from "../../src/domain/diagnosis.js";
import type { Evidence } from "../../src/domain/evidence.js";

describe("四组基线的测量口径", () => {
  it("统计执行过的重复、空结果和失败，不把被拦截或状态操作算作无效取证", () => {
    const start = "2026-12-02T00:00:00.987Z";
    const row = (id: string, status: string, error_code: string | null = null, args_json: unknown = { start }): ToolCallRow => ({
      provider_tool_call_id: id, name: "search_logs", status, error_code, duration_ms: 15, args_json,
    });
    const result = measureTools([
      row("first", "empty"),
      row("duplicate", "ok", null, { start: start.replace("Z", "+00:00") }),
      row("blocked", "error", "DUPLICATE_QUERY"),
      row("failed", "error", "TIMEOUT", { start, text: "waiting" }),
      { ...row("state", "ok"), name: "manage_hypotheses" },
    ], new Set(["first", "duplicate", "failed", "state"]));
    expect(result).toMatchObject({
      totalToolCalls: 5, diagnosticRequested: 4, diagnosticExecuted: 3, workflowCalls: 1,
      emptyReads: 1, failedReads: 1, unexecutedErrors: 1, duplicateExecuted: 1, duplicateBlocked: 1,
      ineffectiveReads: 3, toolWaitMs: 45,
    });
  });

  it("按 PostgreSQL 精度核对证据窗口，并单独计量直接机制信号", () => {
    const window = { start: "2026-12-02T00:00:00.987Z", end: "2026-12-02T00:01:00.987Z" };
    const log = {
      id: "log", kind: "log", service: "checkout", environment: "lab", temporalScope: "incident_window",
      window: { start: new Date(window.start), end: new Date(window.end) },
      facts: { hits: [{ body: "payment connection refused" }] }, source: { backend: "opensearch" },
    } as unknown as Evidence;
    const ignored = { ...log, id: "old", window: { start: "2026-12-01T00:00:00Z", end: "2026-12-01T00:01:00Z" } };
    const diagnosis: Diagnosis = { schemaVersion: "1", verdict: "diagnosed", summary: "支付不可达", affectedServices: ["checkout", "payment"],
      rootCause: { service: "payment", mechanism: "dependency_unavailable", explanation: "连接被拒绝", evidenceIds: ["log", "old"] },
      findings: [], nextActions: [], alternatives: [], missingEvidence: [] };
    expect(measureEvidence(CASES.T01!, diagnosis, [log, ignored], window, ["checkout", "payment"])).toMatchObject({
      citations: 2, validCitations: 1, directRootEvidence: 1, independentRootCorroboration: false, relevantEvidenceIds: ["log"],
    });
  });

  it("识别 OTel 日志属性里的 SQLSTATE，并用登记版本的源码作独立佐证", () => {
    const window = { start: "2026-12-02T00:00:00Z", end: "2026-12-02T00:01:00Z" };
    const log = {
      id: "log", kind: "log", service: "product-catalog", environment: "lab", temporalScope: "incident_window", window,
      facts: { hits: [{ body: "get product failed", attributes: { error: "pq: column p.marketing_title does not exist (42703)" } }] },
      source: { backend: "opensearch" },
    } as Evidence;
    const code = {
      ...log, id: "code", kind: "code", facts: { text: "select p.marketing_title" },
      source: { backend: "git", revision: "6c79fc0a" },
    } as Evidence;
    delete (code as { window?: Evidence["window"] }).window;
    const diagnosis: Diagnosis = { schemaVersion: "1", verdict: "diagnosed", summary: "商品详情缺列", affectedServices: ["product-catalog"],
      rootCause: { service: "product-catalog", mechanism: "schema_code_mismatch", explanation: "代码查询未迁移的列", evidenceIds: ["log", "code"] },
      findings: [], nextActions: [], alternatives: [], missingEvidence: [] };
    expect(measureEvidence(CASES.T05!, diagnosis, [log, code], window, ["product-catalog"])).toMatchObject({
      citations: 2, validCitations: 2, directRootEvidence: 1, independentRootCorroboration: true, relevantEvidenceIds: ["log", "code"],
    });
  });
});
