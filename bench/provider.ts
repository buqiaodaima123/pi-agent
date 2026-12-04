import { normalizeContext } from "@earendil-works/pi-ai";
import type { ModelRuntime } from "../src/agent/create-agent.js";

export function providerFailure(error: unknown) {
  const message = (error instanceof Error ? error.message : String(error ?? "")).toLowerCase();
  if (/\b402\b|insufficient[_ ]balance|insufficient[_ ]funds/.test(message)) return "provider_balance";
  if (/\b429\b|rate[_ ]limit|resource_exhausted/.test(message)) return "provider_rate_limit";
  if (/\b40[13]\b|invalid[_ ]api[_ ]key|authentication|no api key/.test(message)) return "provider_auth";
  if (/\b50[0234]\b|overloaded|econnreset|enotfound|econnrefused|fetch failed/.test(message)) return "provider_unavailable";
  return null;
}

export async function preflightModel(runtime: ModelRuntime) {
  const context = normalizeContext({ messages: [{ role: "user", content: "Reply OK.", timestamp: Date.now() }] });
  const timeoutMs = 15_000;
  try {
    const stream = await runtime.streamFn(runtime.model, context, { maxTokens: 8, timeoutMs, signal: AbortSignal.timeout(timeoutMs) });
    const result = await stream.result();
    const blocked = result.stopReason === "error" || result.stopReason === "aborted";
    return { status: blocked ? "blocked" : "ok", cause: blocked ? providerFailure(result.errorMessage) ?? "provider_preflight_error" : null,
      tokens: result.usage.totalTokens };
  } catch (error) {
    return { status: "blocked", cause: providerFailure(error) ?? "provider_preflight_error", tokens: null };
  }
}
