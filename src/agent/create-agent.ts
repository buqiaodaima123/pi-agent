import { Agent, type AgentTool, type StreamFn } from "@earendil-works/pi-agent-core";
import { createAssistantMessageEventStream, createModels, type Model } from "@earendil-works/pi-ai";
import { createFauxCore } from "@earendil-works/pi-ai/providers/faux";
import { anthropicProvider } from "@earendil-works/pi-ai/providers/anthropic";
import { deepseekProvider } from "@earendil-works/pi-ai/providers/deepseek";
import type { AppConfig } from "../config.js";

export interface ModelRuntime {
  readonly model: Model<string>;
  readonly streamFn: StreamFn;
  readonly kind: "faux" | "anthropic" | "deepseek";
}

/**
 * 构造模型运行时。
 * - mock：pi-ai 的 faux provider + 脚本化响应，不发真实网络请求，仅用于测试与无凭证开发。
 * - live：Models 集合注册 Anthropic provider，凭证由环境变量解析。
 */
export function createModelRuntime(config: AppConfig): ModelRuntime {
  if (config.llm.mode === "mock") {
    const faux = createFauxCore({
      provider: "faux",
      models: [{ id: "faux-troubleshooter", name: "Faux Troubleshooter" }],
    });
    return { model: faux.getModel(), streamFn: faux.streamSimple, kind: "faux" };
  }

  const models = createModels();
  switch (config.llm.provider) {
    case "anthropic":
      models.setProvider(anthropicProvider());
      break;
    case "deepseek":
      models.setProvider(deepseekProvider());
      break;
    default:
      throw new Error("unsupported LLM_PROVIDER: " + config.llm.provider);
  }
  const model = models.getModel(config.llm.provider, config.llm.modelId);
  if (model === undefined) {
    throw new Error("Configured model is not available: " + config.llm.provider + "/" + config.llm.modelId);
  }
  return { model, streamFn: (m, c, o) => models.streamSimple(m, c, o), kind: config.llm.provider === "deepseek" ? "deepseek" : "anthropic" };
}

export interface CreateTroubleshooterArgs {
  readonly modelRuntime: ModelRuntime;
  /** 异构工具列表，沿用 pi-agent-core 对 Agent.tools 的容器类型。 */
  readonly tools: AgentTool<any>[];
  readonly systemPrompt: string;
  readonly hooks?: Pick<NonNullable<ConstructorParameters<typeof Agent>[0]>,
    "beforeToolCall" | "afterToolCall" | "transformContext" | "finishTurn">;
}

export function endModelRequest(model: Model<string>, reason: "aborted" | "error", message: string): ReturnType<typeof createAssistantMessageEventStream> {
  const stream = createAssistantMessageEventStream();
  const response = {
    role: "assistant" as const, content: [], api: model.api, provider: model.provider, model: model.id,
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    stopReason: reason, errorMessage: message, timestamp: Date.now(),
  };
  stream.push({ type: "error", reason, error: response });
  stream.end(response);
  return stream;
}

/** G0 最小形状：一个 run 一个 Agent 实例，顺序执行工具。 */
export function createTroubleshooterAgent(args: CreateTroubleshooterArgs): Agent {
  return new Agent({
    initialState: {
      systemPrompt: args.systemPrompt,
      model: args.modelRuntime.model,
      tools: args.tools,
    },
    streamFn: args.modelRuntime.streamFn,
    toolExecution: "sequential",
    ...args.hooks,
  });
}
