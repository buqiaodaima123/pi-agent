import type { Mechanism } from "./diagnosis.js";
import { independentSources, logSignalText, type Evidence, type LogSignal, type ToolStatus } from "./evidence.js";

export type EvidenceRelation = "supports" | "refutes" | "context" | "irrelevant" | "undetermined";
export interface EvidenceAssessment {
  readonly evidenceId: string;
  readonly relation: EvidenceRelation;
  readonly reason: string;
  readonly resolution?: { evidenceId: string; reason: string };
}
export interface Hypothesis {
  readonly id: string;
  readonly service: string;
  readonly mechanism: Mechanism;
  readonly claim: string;
  readonly revision: number;
  readonly assessments: readonly EvidenceAssessment[];
  readonly exclusion?: string;
}
export interface Probe {
  readonly callId: string;
  readonly hypothesisId: string;
  readonly tool: string;
  readonly question: string;
  readonly status: "started" | ToolStatus;
  readonly evidenceIds: readonly string[];
  readonly errorCode?: string;
}
export interface InvestigationState {
  readonly hypotheses: readonly Hypothesis[];
  readonly probes: readonly Probe[];
}
export type HypothesisChange =
  | { action: "create"; service: string; mechanism: Mechanism; claim: string }
  | { action: "revise"; id: string; claim: string; reason: string }
  | { action: "assess"; id: string; evidenceId: string; relation: EvidenceRelation; reason: string }
  | { action: "exclude"; id: string; reason: string }
  | { action: "resolve_refutation"; id: string; evidenceId: string; resolutionEvidenceId: string; reason: string };

export const emptyInvestigation: InvestigationState = { hypotheses: [], probes: [] };

export function openRefutations(hypothesis: Hypothesis): readonly EvidenceAssessment[] {
  return hypothesis.assessments.filter((item) => item.relation === "refutes" && item.resolution === undefined);
}

export function hypothesisStatus(hypothesis: Hypothesis): "open" | "supported" | "challenged" | "excluded" {
  if (hypothesis.exclusion !== undefined) return "excluded";
  if (openRefutations(hypothesis).length > 0) return "challenged";
  return hypothesis.assessments.some((item) => item.relation === "supports") ? "supported" : "open";
}

export function activeHypothesis(state: InvestigationState, id: string): Hypothesis {
  const hypothesis = state.hypotheses.find((item) => item.id === id);
  if (hypothesis === undefined || hypothesis.exclusion !== undefined) throw new Error("无活动假设 " + id);
  return hypothesis;
}

export function changeHypotheses(state: InvestigationState, changes: readonly HypothesisChange[],
  allowedServices: readonly string[], evidence: readonly Evidence[]): InvestigationState {
  const byId = new Map(evidence.map((item) => [item.id, item]));
  const proved = new Set(state.probes.flatMap((probe) => probe.evidenceIds));
  let current = state;
  for (const change of changes) {
    if (change.action === "create") {
      if (!allowedServices.includes(change.service)) throw new Error("假设服务超出排查范围");
      if (current.hypotheses.length >= 6) throw new Error("本轮假设已达上限 6");
      if (current.hypotheses.some((item) => item.service === change.service && item.mechanism === change.mechanism)) {
        throw new Error("已有同服务、同机制的假设，请更新原假设");
      }
      const hypothesis: Hypothesis = {
        id: "H" + (current.hypotheses.length + 1), service: change.service, mechanism: change.mechanism,
        claim: change.claim.trim(), revision: 1, assessments: [],
      };
      if (!hypothesis.claim) throw new Error("假设描述不能为空");
      current = { ...current, hypotheses: [...current.hypotheses, hypothesis] };
      continue;
    }
    const hypothesis = activeHypothesis(current, change.id);
    const reason = change.reason.trim();
    if (!reason) throw new Error("请说明变更依据");
    let updated: Hypothesis;
    switch (change.action) {
      case "revise":
        if (!change.claim.trim() || change.claim.trim() === hypothesis.claim) throw new Error("请提供修订后的假设描述");
        updated = { ...hypothesis, claim: change.claim.trim(), revision: hypothesis.revision + 1 };
        break;
      case "assess": {
        const evidence = byId.get(change.evidenceId);
        if (!proved.has(change.evidenceId) || evidence === undefined) throw new Error("证据必须来自本轮已完成的取证");
        if ((change.relation === "supports" || change.relation === "refutes") && !evidenceTouchesService(evidence, hypothesis.service)) {
          throw new Error("证据应涉及假设服务才能作为支持或反证，可标记为背景");
        }
        const prior = hypothesis.assessments.find((item) => item.evidenceId === change.evidenceId);
        if (prior !== undefined) {
          if (prior.relation === change.relation) throw new Error("此证据已有相同判断");
          if (prior.relation === "supports" || prior.relation === "refutes") throw new Error("已有支持或反驳记录，请用新证据修正判断");
        }
        updated = { ...hypothesis, assessments: [
          ...hypothesis.assessments.filter((item) => item.evidenceId !== change.evidenceId),
          { evidenceId: change.evidenceId, relation: change.relation, reason },
        ] };
        break;
      }
      case "exclude":
        if (openRefutations(hypothesis).length === 0) throw new Error("排除假设需要本轮反证");
        updated = { ...hypothesis, exclusion: reason };
        break;
      case "resolve_refutation": {
        const refute = byId.get(change.evidenceId);
        const resolution = byId.get(change.resolutionEvidenceId);
        const refuteProbe = current.probes.findIndex((probe) => probe.evidenceIds.includes(change.evidenceId));
        const resolutionProbe = current.probes.findIndex((probe) => probe.evidenceIds.includes(change.resolutionEvidenceId));
        if (!openRefutations(hypothesis).some((item) => item.evidenceId === change.evidenceId) ||
          !refute || !resolution || resolutionProbe <= refuteProbe ||
          !independentSources(refute, resolution) ||
          !hypothesis.assessments.some((item) => item.evidenceId === resolution.id && item.relation === "supports") ||
          mechanismEvidence(hypothesis, resolution) !== "direct") {
          throw new Error("解除反证需要更晚采集、来自独立来源且直接支持该机制的证据");
        }
        updated = { ...hypothesis, assessments: hypothesis.assessments.map((item) => item.evidenceId === refute.id
          ? { ...item, resolution: { evidenceId: resolution.id, reason } } : item) };
        break;
      }
    }
    current = { ...current, hypotheses: current.hypotheses.map((item) => item.id === updated.id ? updated : item) };
  }
  return current;
}

function serviceMention(text: string, service: string): boolean {
  const marker = service.toLowerCase().replace(/[\W_]/g, "");
  return marker !== "" && text.toLowerCase().replace(/[\W_]/g, "").includes(marker);
}

export function evidenceTouchesService(evidence: Evidence, service: string): boolean {
  if (evidence.service === service) return true;
  const facts = evidence.facts as {
    traces?: { services?: string[] }[];
    spanServices?: string[];
    spans?: { service?: string; operation?: string }[];
    hits?: { body?: string }[];
  } | null;
  return facts?.spanServices?.includes(service) === true ||
    facts?.traces?.some((trace) => trace.services?.includes(service)) === true ||
    facts?.spans?.some((span) => span.service === service || serviceMention(span.operation ?? "", service)) === true ||
    facts?.hits?.some((hit) => serviceMention(hit.body ?? "", service)) === true;
}

/** 仅用取证器保存的结构化事实评级。模型给出的关系说明不能充当运行信号。 */
export function mechanismEvidence(hypothesis: Pick<Hypothesis, "service" | "mechanism">, evidence: Evidence): "direct" | "corroborating" | "context" {
  const facts = evidence.facts as {
    hits?: LogSignal[];
    metric?: string; max?: number; min?: number; operation?: string; unit?: string; requestCount?: number; sampleCount?: number;
    samples?: { at?: string; instances?: { running: boolean; state: string; finishedAt: string }[] }[];
    spans?: { spanId: string; parentSpanId?: string | null; service: string; operation?: string; durationMs: number; error: boolean;
      statusCode?: string | null; spanKind?: string | null; dbRelation?: string; dbLockSignal?: string }[];
    verifiedSpanTiming?: { spanId: string; selfTimeMs: number }[];
    view?: string; rows?: { waiting_pid?: number; blocking_pid?: number; waiting_application?: string; waiting_trace_id?: string; wait_event_type?: string }[];
    linkedServiceCalls?: { service: string; error: boolean }[];
    text?: string; diff?: string; deployment?: { configuration?: Record<string, unknown> };
  } | null;
  if (!facts) return "context";
  const own = evidence.service === hypothesis.service;
  const mentions = (text: string): boolean => serviceMention(text, hypothesis.service);
  const lines = (facts.hits ?? []).map(logSignalText);
  const namedLog = lines.filter(mentions).join("\n");
  const log = own ? lines.join("\n") : namedLog;
  const spans = (facts.spans ?? []).filter((span) => span.service === hypothesis.service || mentions(span.operation ?? ""));
  const namedErrors = spans.some((span) => span.error);
  const slowSpan = spans.some((span) => {
    if (span.service !== hypothesis.service || span.spanKind === "client" || span.durationMs < 1_000) return false;
    const timing = facts.verifiedSpanTiming?.find((item) => item.spanId === span.spanId);
    if (timing !== undefined) return timing.selfTimeMs >= 1_000 && timing.selfTimeMs > span.durationMs * 0.5;
    return !evidence.truncated && (facts.spans ?? []).filter((child) => child.parentSpanId === span.spanId && child.service !== span.service)
      .every((child) => child.durationMs < span.durationMs * 0.5);
  });
  const errorRate = own && facts.metric === "http_error_rate" && (facts.max ?? 0) > 0;
  const latency = own && facts.metric === "http_latency_p95" && (facts.max ?? 0) >= (facts.unit === "milliseconds" ? 1_000 : 1) &&
    (facts.operation === undefined ? (facts.max ?? 0) >= 2 * (facts.min ?? 0) : (facts.requestCount ?? 0) >= 2 && (facts.sampleCount ?? 0) >= 2);
  const isRuntime = evidence.temporalScope === "incident_window" && evidence.window !== undefined;
  const stopped = own && facts.metric === "service_runtime" && evidence.source.backend === "docker-runtime" &&
    new Set(facts.samples?.filter(({ at, instances }) => at && instances?.length && instances.every((instance) =>
      instance.running === false && ["exited", "dead"].includes(instance.state) &&
      Date.parse(instance.finishedAt) > 0 && Date.parse(instance.finishedAt) <= Date.parse(at))).map(({ at }) => at)).size >= 2;

  switch (hypothesis.mechanism) {
    case "dependency_unavailable":
      if (isRuntime && (/connection refused|no route to host|name resolution|failed to connect|code\s*[=:]\s*unavailable|\bECONNREFUSED\b/i.test(namedLog) ||
        spans.some((span) => mentions(span.operation ?? "") && span.error && /^(503|UNAVAILABLE|14)$/.test(span.statusCode ?? "")))) return "direct";
      if (isRuntime && (stopped || namedErrors || errorRate)) return "corroborating";
      break;
    case "dependency_latency":
      if (isRuntime && (slowSpan || /\b(slow request|slow query|latency threshold|processing took)\b/i.test(log))) return "direct";
      if (isRuntime && (latency || /deadline exceeded|timed out|timeout/i.test(log))) return "corroborating";
      break;
    case "database_lock":
      if (isRuntime && /deadlock detected|lock wait|waiting for (?:a )?lock|lock timeout|could not obtain lock|\b(?:55P03|40P01)\b/i.test(log)) return "direct";
      if (isRuntime && evidence.source?.backend === "jaeger" && spans.some((span) =>
        span.service === hypothesis.service && span.error && span.dbRelation && span.dbLockSignal)) return "direct";
      if (isRuntime && own && evidence.source?.backend === "postgres" && facts.view === "locks" && facts.rows?.some((row) =>
        row.waiting_application === hypothesis.service && row.wait_event_type === "Lock" && row.waiting_trace_id &&
        typeof row.waiting_pid === "number" && typeof row.blocking_pid === "number")) return "direct";
      if (own && evidence.kind === "database" && facts.view === "locks" &&
        facts.rows?.some((row) => typeof row.waiting_pid === "number" && typeof row.blocking_pid === "number")) return "corroborating";
      if (isRuntime && evidence.source?.backend === "jaeger" && spans.some((span) =>
        span.service === hypothesis.service && span.error && span.dbRelation)) return "corroborating";
      if (isRuntime && evidence.source?.backend === "jaeger" && facts.linkedServiceCalls?.some((call) =>
        call.service === hypothesis.service && call.error)) return "corroborating";
      break;
    case "schema_code_mismatch":
      if (isRuntime && /(?:column|relation|table) [^\n]{1,180} does not exist|undefined_column|undefined_table|\b(?:42703|42P01)\b/i.test(log)) return "direct";
      if (own && (evidence.kind === "database" && facts.view === "schema" && !!facts.rows?.length ||
        evidence.kind === "code" && !!(facts.text || facts.diff || facts.hits?.length))) return "corroborating";
      break;
    case "other":
      if (isRuntime && (own && /\b(exception|fatal|assertion failed|panic)\b/i.test(log) || namedErrors)) return "direct";
      if (isRuntime && (errorRate || latency || slowSpan || /error|failed/i.test(log))) return "corroborating";
      break;
  }
  return "context";
}
