import { compile, obj, str, oneOf, opt, arr, int, type Static } from "@earendil-works/pi-schema";
import { createHash } from "node:crypto";

export const INCIDENT_SOURCES = ["alertmanager", "feishu", "api", "benchmark"] as const;
export const SEVERITIES = ["info", "warning", "critical"] as const;

export const incidentInputSchema = obj({
  schemaVersion: oneOf(["1"]),
  source: oneOf(INCIDENT_SOURCES),
  sourceEventId: str({ minLength: 1, maxLength: 200 }),
  environment: oneOf(["lab"]),
  service: str({ minLength: 1, maxLength: 100 }),
  symptom: str({ minLength: 1, maxLength: 2000 }),
  severity: oneOf(SEVERITIES),
  observedAt: str({ minLength: 20, maxLength: 40 }),
  window: obj({
    start: str({ minLength: 20, maxLength: 40 }),
    end: str({ minLength: 20, maxLength: 40 }),
  }),
  labels: obj({}, { open: true }),
  traceIds: arr(str({ minLength: 8, maxLength: 64 }), { maxItems: 5 }),
  externalAlert: opt(
    obj({
      fingerprint: str({ minLength: 1, maxLength: 200 }),
      startsAt: str({ minLength: 20, maxLength: 40 }),
      endsAt: opt(str({ minLength: 20, maxLength: 40 })),
      status: oneOf(["firing", "resolved"]),
    }),
  ),
});

export type IncidentInput = Static<typeof incidentInputSchema>;

const checkIncident = compile(incidentInputSchema);
export const MAX_ALERT_WINDOW_MINUTES = 30;

export interface ValidationIssue {
  readonly path: string;
  readonly keyword: string;
  readonly message: string;
}

export function validateIncidentInput(value: unknown): { ok: true; value: IncidentInput } | { ok: false; issues: ValidationIssue[] } {
  const result = checkIncident.validate(value);
  if (!result.ok) return { ok: false, issues: result.errors };
  const issues: ValidationIssue[] = [];
  const start = Date.parse(result.value.window.start);
  const end = Date.parse(result.value.window.end);
  if (!Number.isFinite(start) || !Number.isFinite(end)) {
    issues.push({ path: "/window", keyword: "format", message: "start/end 必须是 ISO 8601" });
  } else {
    if (end <= start) issues.push({ path: "/window/end", keyword: "range", message: "end 必须晚于 start" });
    const minutes = (end - start) / 60_000;
    if (result.value.source === "alertmanager" && minutes > MAX_ALERT_WINDOW_MINUTES) {
      issues.push({ path: "/window", keyword: "range", message: "告警窗口不得超过 " + MAX_ALERT_WINDOW_MINUTES + " 分钟" });
    }
  }
  if (issues.length > 0) return { ok: false, issues };
  return { ok: true, value: result.value };
}

/** §10.2 episode key：source/receiver/environment + fingerprint（缺失时用排序 labels 的 hash）+ startsAt */
export function episodeKey(input: IncidentInput): string {
  // labels 由 schema 以 open object 校验为 string→string；此处收窄类型以便索引
  const labels = input.labels as Record<string, string>;
  const receiver = labels["receiver"] ?? "";
  const fingerprint = input.externalAlert?.fingerprint ?? sortedLabelsHash(labels);
  const startsAt = input.externalAlert?.startsAt ?? input.observedAt;
  return [input.source, receiver, input.environment, fingerprint, startsAt].join("|");
}

/** §10.2 receipt key：episode key + status + endsAt；同一 firing 的重复投递只更新计数 */
export function receiptKey(input: IncidentInput): string {
  const status = input.externalAlert?.status ?? "firing";
  const endsAt = input.externalAlert?.endsAt ?? "";
  return [episodeKey(input), status, endsAt].join("|");
}

export function sortedLabelsHash(labels: Record<string, string>): string {
  const pairs = Object.keys(labels)
    .sort()
    .map((key) => key + "=" + (labels[key] ?? ""));
  return createHash("sha256").update(pairs.join("\n")).digest("hex").slice(0, 32);
}

/** 事件唯一键：同一服务 + 同一症状 + 同一时间窗只允许一个事件 */
export function incidentKey(input: IncidentInput): string {
  return [input.environment, input.service, input.window.start, episodeKey(input)].join("|");
}
