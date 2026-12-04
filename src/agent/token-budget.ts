import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { Tokenizer } from "@huggingface/tokenizers";
import { encode } from "gpt-tokenizer/encoding/o200k_base";
import type { Message, Model, Usage } from "@earendil-works/pi-ai";
import type { BudgetsConfig } from "../config.js";

export type BudgetBlock = "context" | "input_tokens" | "output_tokens" | "deadline";
export type ContextMode = "legacy" | "metered" | "adaptive" | "closing";

export function modelUsage(usage: Usage) {
  return { input: usage.input + usage.cacheRead + usage.cacheWrite, uncachedInput: usage.input,
    output: usage.output, cacheRead: usage.cacheRead, cacheWrite: usage.cacheWrite, total: usage.totalTokens };
}

let localTokenizer: Tokenizer | null | undefined;
export function createTokenEstimator(model: Pick<Model<string>, "provider" | "id">) {
  if (model.provider === "deepseek" && /^(deepseek-flash|deepseek-v4-)/.test(model.id) && localTokenizer === undefined) {
    try {
      const file = readFileSync(process.env["PIOPS_DEEPSEEK_TOKENIZER"] ?? resolve("work/tokenizers/deepseek-v4.json"));
      localTokenizer = new Tokenizer(JSON.parse(file.toString("utf8")) as object, {});
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      localTokenizer = null;
    }
  }
  const tokenizer = model.provider === "deepseek" && /^(deepseek-flash|deepseek-v4-)/.test(model.id) ? localTokenizer : null;
  const cache = new Map<string, number>();
  const count = (value: string): number => {
    const key = createHash("sha256").update(value).digest("hex");
    const cached = cache.get(key);
    if (cached !== undefined) return cached;
    const size = tokenizer ? tokenizer.encode(value, { add_special_tokens: false }).ids.length : encode(value, { disallowedSpecial: new Set() }).length;
    if (cache.size >= 256) cache.delete(cache.keys().next().value!);
    cache.set(key, size);
    return size;
  };
  const countValue = (value: unknown) => count(typeof value === "string" ? value : JSON.stringify(value ?? null));
  return {
    name: tokenizer ? "deepseek-v4-vocab" : "o200k-base-proxy",
    margin: tokenizer ? 0.05 : 0.12,
    count(messages: readonly Message[]): number {
      let total = 12;
      for (const message of messages) {
        total += 8;
        if (typeof message.content === "string") total += count(message.content);
        else for (const part of message.content) {
          if (part.type === "text") total += count(part.text);
          if (part.type === "thinking") total += count(part.thinking);
          if (part.type === "toolCall") total += 20 + count(part.name) + countValue(part.arguments);
          if (part.type === "image") throw new Error("PiOps 取证上下文只支持文本");
        }
        if (message.role === "system") {
          if (message.sections !== undefined) total += countValue(message.sections);
          if (message.toolsAdded?.length) total += 192 + message.toolsAdded.reduce((sum, tool) => sum + 12 + countValue(tool), 0);
        }
      }
      return total;
    },
  };
}

export interface ProjectionAudit {
  trigger: string;
  before: number;
  after: number;
  kept: Record<string, number>;
  compacted: Record<string, number>;
  critical: { expected: string[]; retained: string[]; refutations: string[]; retainedRefutations: string[] };
}

export class ModelBudget {
  readonly estimator: ReturnType<typeof createTokenEstimator>;
  readonly contextWindow: number;
  readonly outputLimit: number;
  private observedInput = 0;
  private observedOutput = 0;
  private unknownInput = 0;
  private unknownOutput = 0;
  private overage = 0;
  readonly rounds: Array<{
    turn: number; stage: string; before: number; after: number; unpadded: number; maxOutput: number;
    estimator: string; projection: ProjectionAudit | null; startedAt: number; sent: boolean;
    block: BudgetBlock | null; actual?: ReturnType<typeof modelUsage> | null; errorTokens?: number;
    reserve?: { input: number; output: number; timeMs: number; requests: number };
    requestAndToolBudget?: { requests: number; tools: number; submissions: number };
    durationMs?: number; stop?: string; remaining: ReturnType<ModelBudget["remaining"]>;
  }> = [];

  constructor(model: Model<string>, private readonly limits: BudgetsConfig["model"], readonly deadline: number) {
    this.estimator = createTokenEstimator(model);
    this.contextWindow = model.contextWindow;
    this.outputLimit = Math.min(model.maxTokens, limits.maxOutputTokens);
  }

  estimate(messages: readonly Message[]) {
    const raw = this.estimator.count(messages);
    return { raw, guarded: raw + Math.max(64, Math.ceil(raw * this.estimator.margin), this.overage) };
  }

  remaining() {
    return { input: Math.max(0, this.limits.maxInputTokensPerRun - this.observedInput - this.unknownInput),
      output: Math.max(0, this.limits.maxOutputTokensPerRun - this.observedOutput - this.unknownOutput),
      timeMs: Math.max(0, this.deadline - Date.now()), observedInput: this.observedInput, observedOutput: this.observedOutput,
      unknownInput: this.unknownInput, unknownOutput: this.unknownOutput };
  }

  inputLimit(maxOutput: number) {
    return Math.min(this.limits.maxVisibleContextTokens, this.contextWindow - maxOutput);
  }

  start(turn: number, stage: string, messages: readonly Message[], projection: ProjectionAudit | null,
    reserve?: { input: number; output: number; timeMs: number; requests: number }, legacy = false) {
    const remaining = this.remaining();
    const estimate = this.estimate(messages);
    const availableOutput = remaining.output + (legacy ? remaining.unknownOutput : 0);
    const availableInput = remaining.input + (legacy ? remaining.unknownInput : 0) - (reserve?.input ?? 0);
    const maxOutput = Math.max(0, Math.min(this.outputLimit, availableOutput - (reserve?.output ?? 0)));
    const input = legacy ? Buffer.byteLength(JSON.stringify(messages), "utf8") : estimate.guarded;
    const contextLimit = this.inputLimit(legacy ? this.limits.maxOutputTokens : maxOutput);
    const block: BudgetBlock | null = remaining.timeMs === 0 ? "deadline" : input > contextLimit ? "context" :
      input > availableInput ? "input_tokens" : maxOutput <= 0 ? "output_tokens" : null;
    const round = { turn, stage, before: projection?.before ?? estimate.guarded, after: estimate.guarded, unpadded: estimate.raw,
      maxOutput, estimator: this.estimator.name, projection, startedAt: Date.now(), sent: block === null, block, remaining, reserve,
      ...(legacy ? { legacyBytes: input } : {}) };
    this.rounds.push(round);
    return round;
  }

  complete(usage: Usage, stop: string) {
    const round = this.rounds.at(-1);
    if (round === undefined || !round.sent || round.stop !== undefined) return;
    round.durationMs = Date.now() - round.startedAt;
    round.stop = stop;
    round.actual = usage.totalTokens > 0 ? modelUsage(usage) : null;
    if (round.actual !== null) {
      this.observedInput += round.actual.input;
      this.observedOutput += round.actual.output;
      round.errorTokens = round.actual.input - round.after;
      const undercount = round.actual.input - round.unpadded;
      if (undercount > 0) this.overage = Math.max(this.overage, undercount + 32);
    } else {
      // A sent request without usage may have been processed before the transport failed.
      this.unknownInput += round.after;
      this.unknownOutput += round.maxOutput;
    }
    round.remaining = this.remaining();
  }
}
