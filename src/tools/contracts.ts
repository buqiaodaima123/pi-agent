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
export const MAX_ERROR_BYTES = 800;

export function limitUtf8(text: string, limit: number): string {
  const buffer = Buffer.from(text, "utf8");
  if (buffer.length <= limit) return text;
  return buffer.subarray(0, Math.max(0, limit - 3)).toString("utf8").replace(/\uFFFD$/, "") + "…";
}

export function replyOk<T>(data: T, evidenceIds: readonly string[], truncated = false): ToolReply<T> {
  return { status: truncated ? "partial" : "ok", evidenceIds, data, truncated };
}

export function replyEmpty<T>(data: T): ToolReply<T> {
  return { status: "empty", evidenceIds: [], data, truncated: false };
}

export function replyError(code: ToolErrorCode, message: string, retryable = false): ToolReply<never> {
  if (message.startsWith("BUDGET_EXCEEDED:")) {
    return { status: "error", evidenceIds: [], truncated: false,
      error: { code: "BUDGET_EXCEEDED", message: limitUtf8(message.slice("BUDGET_EXCEEDED:".length).trim(), MAX_ERROR_BYTES), retryable: false } };
  }
  return { status: "error", evidenceIds: [], truncated: false, error: { code, message: limitUtf8(message, MAX_ERROR_BYTES), retryable } };
}

export function queryError(error: unknown): ToolReply<never> {
  const { message, name, code } = error as Error & { code?: string };
  for (const known of ["OUT_OF_SCOPE", "INVALID_ARGUMENT", "DATA_NOT_READY"] as const) {
    if (message.startsWith(known + ":")) return replyError(known, message);
  }
  if (/HTTP (401|403)\b/.test(message) || code === "42501" || code === "28P01") {
    return replyError("PERMISSION_DENIED", "数据源拒绝了查询权限");
  }
  if (name === "TimeoutError" || code === "57014" || /timed?\s*out|timeout/i.test(message)) {
    return replyError("TIMEOUT", "数据源查询超时", true);
  }
  return replyError("BACKEND_UNAVAILABLE", message, true);
}

export function renderReply(reply: ToolReply<unknown>): string {
  if (reply.status === "error") return reply.error?.code + ": " + reply.error?.message;
  const text = JSON.stringify({ status: reply.status, data: reply.data, truncated: reply.truncated, evidenceIds: reply.evidenceIds }, null, 1);
  if (text.length <= MAX_VISIBLE_CHARS) return text;
  return JSON.stringify({
    status: "partial", evidenceIds: reply.evidenceIds, truncated: true,
    preview: text.slice(0, Math.floor(MAX_VISIBLE_CHARS / 2)),
  });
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
  const min = Date.parse(runWindow.start);
  const max = Date.parse(runWindow.end);
  if (!Number.isFinite(start) || !Number.isFinite(end) || start >= end) throw new Error("INVALID_ARGUMENT: 时间窗非法");
  if (start < min || end > max) throw new Error("OUT_OF_SCOPE: 时间窗超出 run 冻结范围");
}
