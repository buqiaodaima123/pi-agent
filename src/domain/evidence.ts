export const EVIDENCE_KINDS = ["metric", "log", "trace", "deployment", "code", "database"] as const;
export type EvidenceKind = (typeof EVIDENCE_KINDS)[number];

export type TemporalScope = "incident_window" | "current_only";

export interface Evidence {
  readonly id: string;
  readonly runId: string;
  readonly attemptId: string;
  readonly toolCallId: string;
  readonly tool: string;
  readonly kind: EvidenceKind;
  readonly service: string;
  readonly environment: string;
  readonly observedAt: string;
  readonly collectedAt: string;
  readonly temporalScope: TemporalScope;
  readonly window?: { readonly start: string; readonly end: string };
  readonly source: { readonly backend: string; readonly queryHash: string; readonly revision?: string };
  readonly summary: string;
  readonly facts: unknown;
  readonly rawRef: string;
  readonly contentHash: string;
  readonly truncated: boolean;
}

export type ToolStatus = "ok" | "empty" | "partial" | "error";

export type ToolErrorCode =
  | "INVALID_ARGUMENT"
  | "OUT_OF_SCOPE"
  | "TIMEOUT"
  | "PERMISSION_DENIED"
  | "BACKEND_UNAVAILABLE"
  | "SOURCE_REVISION_UNKNOWN"
  | "BUDGET_EXCEEDED"
  | "DATA_NOT_READY";

export interface ToolError {
  readonly code: ToolErrorCode;
  readonly message: string;
  readonly retryable: boolean;
}

export interface ToolReply<T> {
  readonly status: ToolStatus;
  readonly evidenceIds: readonly string[];
  readonly data?: T;
  readonly truncated: boolean;
  readonly nextCursor?: string;
  readonly error?: ToolError;
}

/** §8.2：error 与 empty 必须分开；empty 是成功但没有数据，不能设 isError */
export function isFailure(status: ToolStatus): boolean {
  return status === "error";
}
