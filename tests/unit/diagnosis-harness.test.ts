import { describe, expect, it } from "vitest";
import { obj, str } from "@earendil-works/pi-schema";
import { createFauxCore, fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { RunBudget } from "../../src/agent/budget.js";
import { createTroubleshooterAgent } from "../../src/agent/create-agent.js";
import { compactContext, createDiagnosisHarness } from "../../src/agent/harness.js";

describe("Pi 诊断运行控制", () => {
  it("SDK 先拦截重复查询与未获准的代码读取，并保留提交轮次", async () => {
    const faux = createFauxCore({ provider: "faux", models: [{ id: "tests", name: "Tests" }] });
    const request = { service: "checkout" };
    faux.setResponses([
      fauxAssistantMessage([
        fauxToolCall("query_metrics", request),
        fauxToolCall("query_metrics", request),
        fauxToolCall("read_code", request),
      ], { stopReason: "toolUse" }),
      fauxAssistantMessage([
        fauxToolCall("query_metrics", { service: "shipping" }),
        fauxToolCall("submit_diagnosis", request),
      ], { stopReason: "toolUse" }),
    ]);
    const budget = new RunBudget({ maxToolCalls: 2, maxSubmissions: 1, maxModelRequests: 2 });
    const executed: string[] = [];
    let submitted = false;
    const hooks = createDiagnosisHarness({
      budget, lastInvestigationTurn: 1, maxModelRequests: 2, maxContextSize: 24_000,
      allowedServices: ["checkout", "shipping"], retryableAttempts: 2, loadEvidence: async () => [],
      isSubmitted: () => submitted, governance: true,
    });
    const agent = createTroubleshooterAgent({
      modelRuntime: { model: faux.getModel(), streamFn: faux.streamSimple, kind: "faux" },
      systemPrompt: "只读取证", hooks,
      tools: ["query_metrics", "read_code", "submit_diagnosis"].map((name) => ({
        name, label: name, description: name, parameters: obj({ service: str() }),
        execute: async () => {
          executed.push(name);
          if (name === "submit_diagnosis") submitted = true;
          return { content: [{ type: "text", text: "ok" }], details: { status: "ok" } };
        },
      })),
    });
    agent.subscribe((event) => { if (event.type === "turn_start") budget.onTurnStart(); });
    await agent.prompt("排查 checkout");
    expect(executed).toEqual(["query_metrics", "submit_diagnosis"]);
    const results = agent.state.messages.filter((message) => message.role === "toolResult");
    expect(results).toHaveLength(5);
    expect(results.filter((message) => message.isError).map((item) => JSON.stringify(item.content)).join(" ")).toMatch(/DUPLICATE_QUERY.*EVIDENCE_REQUIRED.*BUDGET_EXCEEDED/);
    expect(budget.snapshot()).toEqual({ toolCalls: 1, submissions: 1, modelRequests: 2 });
  });

  it("压缩旧工具结果时保留引用和 toolCallId，原始消息保持完整", () => {
    const messages: AgentMessage[] = [
      { role: "user", content: "排查 checkout", timestamp: 1 },
      { role: "toolResult", toolCallId: "old", toolName: "query_metrics", content: [{ type: "text", text: "long ".repeat(600) }], isError: false, timestamp: 2 },
      { role: "toolResult", toolCallId: "new", toolName: "query_metrics", content: [{ type: "text", text: "recent output" }], isError: false, timestamp: 3 },
    ];
    const output = compactContext(messages, 1_000, new Map([["old", "evidence id abc-123"], ["new", "latest id"]]));
    expect(output[1]).toMatchObject({ toolCallId: "old", content: [{ text: "evidence id abc-123" }] });
    expect(output[2]).toBe(messages[2]);
    expect(JSON.stringify(messages[1])).toContain("long long");
  });

  it("截断超长工具错误和 details，保留错误码、调用编号和任务", () => {
    const huge = "上游服务返回无法解析的响应".repeat(10_000);
    const messages: AgentMessage[] = [
      { role: "user", content: "排查 checkout", timestamp: 1 },
      { role: "toolResult", toolCallId: "backend", toolName: "search_logs", content: [{ type: "text", text: "BACKEND_UNAVAILABLE: " + huge }],
        isError: true, timestamp: 2, details: { error: { code: "BACKEND_UNAVAILABLE", message: huge } } },
    ];
    const result = compactContext(messages, 1_250, new Map());
    expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThan(1_250);
    expect(result[0]).toBe(messages[0]);
    expect(result[1]).toMatchObject({ toolCallId: "backend", isError: true, details: { error: { code: "BACKEND_UNAVAILABLE" } } });
  });
});
