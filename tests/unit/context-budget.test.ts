import { describe, expect, it } from "vitest";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { Message, Model, Usage } from "@earendil-works/pi-ai";
import { parseSopJson } from "../../bench/methods/sop.js";
import { diagnosticMemory, projectContext } from "../../src/agent/context-budget.js";
import { ModelBudget, modelUsage } from "../../src/agent/token-budget.js";
import { validateDiagnosis } from "../../src/domain/diagnosis.js";
import type { Evidence } from "../../src/domain/evidence.js";
import type { InvestigationState } from "../../src/domain/investigation.js";
import { createReadEvidenceTool } from "../../src/tools/read-evidence.js";

const model = { id: "test", provider: "test", contextWindow: 8_000, maxTokens: 2_048 } as Model<string>;
const limits = { requestTimeoutSeconds: 60, maxOutputTokens: 2048, maxVisibleContextTokens: 2500,
  maxInputTokensPerRun: 4000, maxOutputTokensPerRun: 3000 };
const stamp = 1;
const usage: Usage = { input: 80, cacheRead: 120, cacheWrite: 30, output: 40, totalTokens: 270,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
const window = { start: "2026-12-02T00:00:00Z", end: "2026-12-02T00:01:00Z" };

describe("模型预算口径", () => {
  it("账本以实际 usage 累计并只把缓存算入输入一次", () => {
    const meter = new ModelBudget(model, limits, Date.now() + 10_000);
    const messages: Message[] = [{ role: "user", content: "检查结算链路", timestamp: stamp }];
    const round = meter.start(1, "investigating", messages, null, { input: 0, output: 1300, timeMs: 100, requests: 1 });
    expect(round.sent).toBe(true);
    expect(round.maxOutput).toBe(1700);
    meter.complete(usage, "toolUse");
    meter.complete(usage, "toolUse");
    expect(modelUsage(usage)).toEqual({ input: 230, uncachedInput: 80, cacheRead: 120, cacheWrite: 30, output: 40, total: 270 });
    expect(meter.remaining()).toMatchObject({ input: 3770, output: 2960, observedInput: 230, observedOutput: 40 });
    expect(meter.rounds[0]?.actual?.input).toBe(230);
  });

  it("分开单轮窗口和累计输入，并记录原版本字节误拦截", () => {
    const messages: Message[] = [{ role: "user", content: "支付请求超时，检查调用链。".repeat(150), timestamp: stamp }];
    const legacy = new ModelBudget(model, limits, Date.now() + 10_000);
    const fixed = new ModelBudget(model, limits, Date.now() + 10_000);
    expect(legacy.start(1, "investigating", messages, null, undefined, true).block).toBe("context");
    expect(fixed.start(1, "investigating", messages, null).sent).toBe(true);
    const actual = { ...usage, input: 1975, cacheRead: 0, cacheWrite: 0, totalTokens: 2015 };
    fixed.complete(actual, "toolUse");
    expect(fixed.start(2, "investigating", messages, null).sent).toBe(true);
    fixed.complete(actual, "toolUse");
    expect(fixed.start(3, "investigating", [{ role: "user", content: "继续", timestamp: stamp }], null).block).toBe("input_tokens");
  });

  it("供应商无 usage 时保留预占，不计为已知消耗", () => {
    const meter = new ModelBudget(model, limits, Date.now() + 10_000);
    const round = meter.start(1, "investigating", [{ role: "user", content: "排查", timestamp: stamp }], null);
    meter.complete({ ...usage, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 }, "error");
    expect(meter.remaining()).toMatchObject({ observedInput: 0, unknownInput: round.after, unknownOutput: round.maxOutput });
  });
});

describe("高优先级状态和消息协议", () => {
  it("给模型提示新机制的直接信号，同时保留自主建立和审核假设", () => {
    const evidence = { id: "new", kind: "log", service: "product-catalog", window, temporalScope: "incident_window",
      summary: "详情失败", facts: { hits: [{ body: "get product failed", attributes: { error: "column p.name does not exist (42703)" } }] } } as Evidence;
    const index = new Map([[evidence.id, evidence]]);
    const empty = { hypotheses: [], probes: [] };
    expect(diagnosticMemory(empty, index, ["shipping"]).core.unassignedSignals).toBeUndefined();
    const view = diagnosticMemory(empty, index, ["product-catalog"]).core;
    expect(view.hypotheses).toEqual([]);
    expect(view.unassignedSignals).toEqual([{ evidenceId: evidence.id, service: "product-catalog", mechanism: "schema_code_mismatch" }]);
  });

  it("为旧的关键证据保留编号并成对丢弃较新的无效查询", () => {
    const evidence = { id: "evt-critical", kind: "log", service: "payment", window, temporalScope: "incident_window",
      summary: "连接被拒绝", facts: { hits: [{ body: "payment connection refused" }] } } as Evidence;
    const state: InvestigationState = { hypotheses: [{ id: "H1", service: "payment", mechanism: "dependency_unavailable", claim: "支付不可用",
      revision: 1, assessments: [{ evidenceId: evidence.id, relation: "refutes", reason: "必须复核" }] }], probes: [{ callId: "a",
      tool: "search_logs", hypothesisId: "H1", question: "当时能否连接支付", status: "ok", evidenceIds: [evidence.id] }] };
    const assistant = (id: string) => ({ role: "assistant", timestamp: stamp, content: [{ type: "toolCall", id, name: "search_logs", arguments: {} }] }) as AgentMessage;
    const result = (id: string, detail: unknown, text: string) => ({ role: "toolResult", timestamp: stamp, toolCallId: id,
      toolName: "search_logs", content: [{ type: "text", text }], details: detail, isError: false }) as AgentMessage;
    const messages: AgentMessage[] = [
      { role: "system", content: "系统规则", timestamp: stamp },
      { role: "user", content: "结算告警，观察窗口 " + window.start, timestamp: stamp },
      assistant("a"), result("a", { status: "ok", evidenceIds: [evidence.id] }, "payment connection refused"),
      assistant("b"), result("b", { status: "empty" }, "大量重复日志行".repeat(2000)),
    ];
    const memory = diagnosticMemory(state, new Map([[evidence.id, evidence]]));
    const projected = projectContext(messages, memory, new ModelBudget(model, limits, Date.now() + 10_000), 530, "收尾", new Map(), "input");
    expect(projected.messages.slice(0, 2)).toEqual(messages.slice(0, 2));
    expect(projected.audit).toMatchObject({ trigger: "input", critical: { expected: [evidence.id], retained: [evidence.id],
      refutations: [evidence.id], retainedRefutations: [evidence.id] } });
    const pairs = projected.messages.flatMap((message, index) => message.role === "assistant" ? message.content
      .filter((part) => part.type === "toolCall").map((part) => [part.id, projected.messages[index + 1]]) : []);
    for (const [id, reply] of pairs) expect(reply).toMatchObject({ role: "toolResult", toolCallId: id });
    expect(JSON.stringify(projected.messages.at(-1))).toContain("当时能否连接支付");
    expect(JSON.stringify(projected.messages)).not.toContain("大量重复日志行".repeat(100));
    expect(projected.audit.after).toBeLessThan(projected.audit.before);
  });

  it("分页复核当前尝试的持久化证据，不产生新的证据编号", async () => {
    const id = "847bacad-a276-4416-bc6e-098d568993f1";
    const evidence = { id, kind: "log", service: "payment", facts: { body: "🙂支付连接失败".repeat(600) },
      source: { backend: "opensearch" }, truncated: true } as Evidence;
    const tool = createReadEvidenceTool(async ([wanted]) => wanted === id ? [evidence] : []);
    const view = (result: Awaited<ReturnType<typeof tool.execute>>) => JSON.parse(result.content.map((part) => part.type === "text" ? part.text : "").join(""));
    const first = view(await tool.execute("first", { evidenceId: id }));
    const second = view(await tool.execute("second", { evidenceId: id, offset: first.data.nextOffset }));
    expect(first.evidenceIds).toEqual([]);
    expect(first.data).toMatchObject({ evidenceId: id, sourceTruncated: true });
    expect(first.data.chunk + second.data.chunk).toBe(JSON.stringify(evidence.facts).slice(0, second.data.nextOffset));
    expect((await tool.execute("foreign", { evidenceId: "36dcfb61-868e-44c7-924f-b299df7e5b17" })).isError).toBe(true);
  });
});

describe("SOP 的失败阶段", () => {
  it("区分格式、解析、结构和业务内容；保持根因证据验证", () => {
    expect(parseSopJson("当然可以").failure).toBe("format");
    expect(parseSopJson('{"v":').failure).toBe("parse");
    const context = { runId: "run", environment: "lab", window, allowedServices: ["checkout"], evidence: [] };
    expect(validateDiagnosis(parseSopJson("{}").value, context).failure).toBe("schema");
    expect(validateDiagnosis({ schemaVersion: "1", verdict: "diagnosed", summary: "未证实", affectedServices: ["checkout"],
      rootCause: { service: "checkout", mechanism: "other", explanation: "缺证据", evidenceIds: [] },
      findings: [], alternatives: [], nextActions: [], missingEvidence: [] }, context).failure).toBe("content");
  });
});
