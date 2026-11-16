import { Agent } from "@earendil-works/pi-agent-core";
import { createFauxCore, fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { loadServices } from "../src/config.js";
import { createReadServiceConfigTool } from "../src/tools/config-reader.js";

const rootDir = process.cwd();
const services = loadServices(rootDir);

let toolInvocations = 0;
const tool = createReadServiceConfigTool({
  services: services.services,
  readConfigValue: async (service, key) => {
    toolInvocations += 1;
    if (service.id === "checkout" && key === "PAYMENT_ADDR") return "payment:50051";
    return null;
  },
  now: () => new Date("2026-11-16T12:00:00.000Z"),
});

// 脚本化两轮：第一轮要求工具，第二轮给结论。不发真实网络请求。
const faux = createFauxCore({ provider: "faux", models: [{ id: "faux-troubleshooter", name: "Faux" }] });
faux.setResponses([
  fauxAssistantMessage(
    [fauxText("先确认 checkout 指向的 payment 地址。"), fauxToolCall("read_service_config", { service: "checkout", key: "PAYMENT_ADDR" })],
    { stopReason: "toolUse" },
  ),
  fauxAssistantMessage("checkout 的 PAYMENT_ADDR = payment:50051，配置本身未见异常。", { stopReason: "stop" }),
]);

const events: string[] = [];
const agent = new Agent({
  initialState: { systemPrompt: "你是只读排查助手（smoke 测试）。", model: faux.getModel(), tools: [tool] },
  streamFn: faux.streamSimple,
  toolExecution: "sequential",
});
agent.subscribe((event) => {
  events.push(event.type);
});

const timeout = new Promise<"timeout">((resolve) => setTimeout(() => resolve("timeout"), 20_000));
const run = agent.prompt("排查 checkout 最近10分钟 结算失败").then(() => "done" as const);
const outcome = await Promise.race([run, timeout]);
if (outcome === "timeout") {
  agent.abort();
  console.error("smoke: 超时");
  process.exit(1);
}

const toolResults = agent.state.messages.filter((m) => m.role === "toolResult");
const finalText = agent.state.messages
  .filter((m) => m.role === "assistant")
  .flatMap((m) => (Array.isArray(m.content) ? m.content : []))
  .filter((c) => c.type === "text")
  .map((c) => (c.type === "text" ? c.text : ""))
  .join(" ");

const ok =
  toolInvocations === 1 &&
  toolResults.length === 1 &&
  events.includes("tool_execution_start") &&
  events.includes("tool_execution_end") &&
  finalText.includes("payment:50051");

console.log(JSON.stringify({ ok, toolInvocations, toolResults: toolResults.length, finalText, events }, null, 2));
if (!ok) process.exit(1);
