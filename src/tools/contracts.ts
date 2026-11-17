import type { AgentToolResult } from "@earendil-works/pi-agent-core";
import type { ToolError, ToolErrorCode, ToolStatus } from "../domain/evidence.js";

/** 规格 §8.2：统一工具返回，error 与 empty 必须分开。 */
export interface ToolReply<T> {
  readonly status: ToolStatus;
  readonly evidenceIds: readonly string[];
  readonly data?: T;
  readonly truncated: boolean;
  readonly nextCursor?: string;
  readonly error?: ToolError;
}

export const MAX_VISIBLE_CHARS = 8_000;

export function replyOk<T>(data: T, evidenceIds: readonly string[], truncated = false): ToolReply<T> {
  return { status: truncated ? "partial" : "ok", evidenceIds, data, truncated };
}

export function replyEmpty<T>(data: T): ToolReply<T> {
  return { status: "empty", evidenceIds: [], data, truncated: false };
}

export function replyError(code: ToolErrorCode, message: string, retryable = false): ToolReply<never> {
  return { status: "error", evidenceIds: [], truncated: false, error: { code, message, retryable } };
}

export function renderReply(reply: ToolReply<unknown>): string {
  if (reply.status === "error") return reply.error?.code + ": " + reply.error?.message;
  const text = JSON.stringify({ status: reply.status, data: reply.data, truncated: reply.truncated, evidenceIds: reply.evidenceIds }, null, 1);
  return text.length <= MAX_VISIBLE_CHARS ? text : text.slice(0, MAX_VISIBLE_CHARS) + "\n[已截断]";
}

/** status=error 必须映射为 isError，避免把后端错误当成成功内容（规格 §8.2）。 */
export function toAgentResult(reply: ToolReply<unknown>): AgentToolResult<unknown> {
  const text = renderReply(reply);
  return {
    content: [{ type: "text", text }],
    details: { status: reply.status, evidenceIds: reply.evidenceIds, error: reply.error ?? null },
    ...(reply.status === "error" ? { isError: true } : {}),
  };
}

export function assertInScope(service: string, allowed: readonly string[]): void {
  if (!allowed.includes(service)) throw new Error("OUT_OF_SCOPE: 服务不在本次 run 的允许范围：" + service);
}

export function assertWindow(startIso: string, endIso: string, runWindow: { start: string; end: string }): void {
  const start = Date.parse(startIso);
  const end = Date.parse(endIso);
  const min = Date.parse(runWindow.start) - 60 * 60 * 1000;
  const max = Date.parse(runWindow.end);
  if (!Number.isFinite(start) || !Number.isFinite(end) || start >= end) throw new Error("INVALID_ARGUMENT: 时间窗非法");
  if (start < min || end > max) throw new Error("OUT_OF_SCOPE: 时间窗超出 run 冻结范围");
}
