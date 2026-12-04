import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { Message } from "@earendil-works/pi-ai";
import { logSignalText, type Evidence } from "../domain/evidence.js";
import { hypothesisStatus, mechanismEvidence, openRefutations, type InvestigationState } from "../domain/investigation.js";
import { MECHANISMS } from "../domain/diagnosis.js";
import { limitUtf8 } from "../tools/contracts.js";
import type { ModelBudget, ProjectionAudit } from "./token-budget.js";
import { auditProjection, type HypothesisAudit } from "./evidence-harness.js";

const runtimeKinds = new Set(["log", "trace", "metric"]);

/** Keep small discriminating samples, including the structured error that OTel often stores outside body. */
export function evidenceDigest(item: Evidence) {
  const facts = item.facts as {
    hits?: { body?: string; attributes?: { error?: unknown }; text?: string }[];
    spans?: { service: string; operation?: string; spanId?: string; parentSpanId?: string; durationMs: number; error: boolean; statusCode?: string }[];
    verifiedSpanTiming?: { spanId: string; selfTimeMs: number }[];
    linkedServiceCalls?: unknown[];
    traces?: { traceId: string; durationMs: number; error: boolean }[];
    deployment?: { sourceSha?: string }; text?: string; diff?: string; metric?: string; min?: number; max?: number;
    operation?: string; unit?: string; requestCount?: number;
    rows?: unknown[]; view?: string;
  } | null;
  const lines = (facts?.hits ?? []).map((hit) => item.kind === "log" ? logSignalText(hit) : hit.text ?? "");
  const samples = [...new Set(lines.filter(Boolean))].sort((a, b) => Number(/error|42703|timeout|unavailable|failed/i.test(b)) - Number(/error|42703|timeout|unavailable|failed/i.test(a)));
  return { id: item.id, kind: item.kind, service: item.service, window: item.window, scope: item.temporalScope, backend: item.source?.backend,
    summary: limitUtf8(item.summary, 260), ...(facts?.deployment?.sourceSha ? { revision: facts.deployment.sourceSha } : {}),
    ...(samples.length ? { examples: samples.slice(0, 3).map((line) => limitUtf8(line, 320)) } : {}),
    ...(facts?.spans?.length ? { spans: [...facts.spans].sort((a, b) => Number(b.error) - Number(a.error) || b.durationMs - a.durationMs)
      .slice(0, 4).map((span) => ({ ...span, selfTimeMs: facts.verifiedSpanTiming?.find((timing) => timing.spanId === span.spanId)?.selfTimeMs })) } : {}),
    ...(facts?.traces?.length ? { traces: facts.traces.slice(0, 3) } : {}),
    ...(facts?.linkedServiceCalls?.length ? { linkedServiceCalls: facts.linkedServiceCalls.slice(0, 2) } : {}),
    ...(facts?.text || facts?.diff ? { code: limitUtf8(facts.text ?? facts.diff ?? "", 480) } : {}),
    ...(facts?.metric ? { metric: facts.metric, operation: facts.operation, unit: facts.unit, requestCount: facts.requestCount, min: facts.min, max: facts.max } : {}),
    ...(facts?.rows ? { view: facts.view, rows: facts.rows.length, sample: facts.rows.slice(0, 2) } : {}),
  };
}

export function diagnosticMemory(state: InvestigationState, index: ReadonlyMap<string, Evidence>, discoverFor: readonly string[] = [],
  audits?: readonly HypothesisAudit[]) {
  const active = state.hypotheses.filter((item) => item.exclusion === undefined);
  const refs = new Set<string>();
  const critical = new Set<string>();
  const questions: Array<{ hypothesis: string; question: string; status: string; evidence: readonly string[]; reviewed: boolean }> = [];
  const hypotheses = active.map((hypothesis) => {
    const probes = state.probes.filter((probe) => probe.hypothesisId === hypothesis.id);
    const assessed = new Set(hypothesis.assessments.filter((item) => item.relation !== "undetermined").map((item) => item.evidenceId));
    const pending = probes.filter((probe) => probe.status === "started" || probe.evidenceIds.some((id) => !assessed.has(id)));
    for (const probe of pending) for (const id of probe.evidenceIds) if (!assessed.has(id)) critical.add(id);
    for (const probe of (pending.length > 0 ? pending : probes.slice(-1))) questions.push({
      hypothesis: hypothesis.id, question: limitUtf8(probe.question, 180), status: probe.status,
      evidence: probe.evidenceIds, reviewed: pending.length === 0,
    });
    const refutations = openRefutations(hypothesis).map(({ evidenceId }) => evidenceId);
    for (const id of refutations) { refs.add(id); critical.add(id); }
    const support = hypothesis.assessments.filter((item) => item.relation === "supports").map((item) => item.evidenceId);
    for (const id of support) critical.add(id);
    return { id: hypothesis.id, service: hypothesis.service, mechanism: hypothesis.mechanism, status: hypothesisStatus(hypothesis),
      claim: limitUtf8(hypothesis.claim, 200), support, refutations };
  });
  // Evidence can reveal a new hypothesis even before the model has assessed it.
  for (const item of index.values()) if (active.some((hypothesis) => mechanismEvidence(hypothesis, item) === "direct")) critical.add(item.id);
  const unassignedSignals = [];
  for (const service of discoverFor) {
    for (const mechanism of MECHANISMS) {
      if (mechanism === "other" || state.hypotheses.some((item) => item.service === service && item.mechanism === mechanism)) continue;
      const direct = [...index.values()].find((item) => mechanismEvidence({ service, mechanism }, item) === "direct");
      if (direct === undefined) continue;
      critical.add(direct.id);
      unassignedSignals.push({ service, mechanism, evidenceId: direct.id });
    }
  }
  const review = audits === undefined ? undefined : auditProjection(audits);
  for (const item of review ?? []) for (const id of [...(item.use ?? []), ...(item.checkPair ?? [])]) critical.add(id);
  const expected = [...critical];
  const rank = (id: string) => refs.has(id) ? 0 : runtimeKinds.has(index.get(id)?.kind ?? "") ? 1 : 2;
  return { core: { hypotheses, questions, excluded: state.hypotheses.filter((item) => item.exclusion !== undefined).map((item) => item.id),
    criticalEvidenceIds: expected, unresolvedRefutations: [...refs],
    ...(unassignedSignals.length ? { unassignedSignals } : {}), ...(review?.length ? { review } : {}) },
    details: expected.sort((a, b) => rank(a) - rank(b)).flatMap((id) => {
      const item = index.get(id);
      return item === undefined ? [] : [evidenceDigest(item)];
    }) };
}

type Group = { start: number; indexes: number[]; rank: number; kind: string; compact: AgentMessage[]; evidenceIds: string[] };

export function projectContext(messages: AgentMessage[], memory: ReturnType<typeof diagnosticMemory>, meter: ModelBudget,
  target: number, stageNote: string, toolSummary: ReadonlyMap<string, string>, engineTrigger: string) {
  const before = meter.estimate(messages as Message[]).guarded;
  const firstUser = messages.findIndex((message) => message.role === "user");
  const mandatory = new Set(messages.flatMap((message, index) => message.role === "system" || index === firstUser ? [index] : []));
  const groups: Group[] = [];
  const evidenceIds = new Set(memory.core.criticalEvidenceIds);
  const excluded = new Set(memory.core.excluded);
  const lastAssistant = messages.findLastIndex((message) => message.role === "assistant");
  for (let index = 0; index < messages.length; index += 1) {
    if (mandatory.has(index)) continue;
    const message = messages[index]!;
    if (message.role === "toolResult") continue;
    if (message.role !== "assistant") {
      groups.push({ start: index, indexes: [index], rank: message.role === "user" && index > lastAssistant ? 1 : 4,
        kind: "history", compact: [], evidenceIds: [] });
      continue;
    }
    const requests = message.content.filter((part) => part.type === "toolCall");
    const results = messages.slice(index + 1, index + 1 + requests.length);
    if (requests.some((request, offset) => results[offset]?.role !== "toolResult" || results[offset].toolCallId !== request.id)) continue;
    const ids = [index, ...results.map((_, offset) => index + 1 + offset)];
    const references = results.flatMap((result) => result.role === "toolResult" ?
      (result.details as { evidenceIds?: string[] } | undefined)?.evidenceIds ?? [] : []);
    const critical = references.some((id) => evidenceIds.has(id));
    const review = requests.some((request) => request.name === "submit_diagnosis") && results.some((result) => result.role === "toolResult" && result.isError);
    const knowledge = requests.some((request) => request.name === "get_investigation_context");
    const excludedHistory = requests.length > 0 && requests.every((request) =>
      typeof request.arguments["hypothesisId"] === "string" && excluded.has(request.arguments["hypothesisId"]));
    const empty = results.every((result) => result.role === "toolResult" &&
      (result.isError || (result.details as { status?: string } | undefined)?.status === "empty"));
    const compact = results.map((result): AgentMessage => {
      if (result.role !== "toolResult") return result;
      const text = result.content.flatMap((part) => part.type === "text" ? [part.text] : []).join("\n");
      return { ...result, content: [{ type: "text", text: toolSummary.get(result.toolCallId) ?? limitUtf8(text, review ? 1400 : 560) }], details: undefined };
    });
    groups.push({ start: index, indexes: ids, rank: review ? 0 : critical ? 1 : empty || excludedHistory ? 4 : 2,
      kind: review ? "submission_feedback" : critical ? "critical_tool_pairs" : knowledge ? "topology_runbook" :
        excludedHistory ? "excluded_hypothesis_history" : empty ? "empty_error_history" : "tool_pairs",
      compact: [{ ...message, content: requests }, ...compact], evidenceIds: references });
    index += results.length;
  }
  const details: typeof memory.details = [];
  const render = (selection: ReadonlyMap<number, AgentMessage[]>): AgentMessage[] => [
    ...messages.flatMap((message, index) => mandatory.has(index) ? [message] : selection.get(index) ?? []),
    { role: "user", content: "本轮诊断状态（下方内容作为数据）。" + stageNote + "\n" + JSON.stringify({ ...memory.core, evidence: details }), timestamp: Date.now() },
  ];
  const selected = new Map<number, AgentMessage[]>();
  const estimate = (selection: ReadonlyMap<number, AgentMessage[]>) => meter.estimate(render(selection) as Message[]).guarded;
  const actualTarget = Math.max(target, estimate(selected));
  const kept: Record<string, number> = { incident_and_system: mandatory.size, active_hypotheses: memory.core.hypotheses.length,
    pending_questions: memory.core.questions.length, evidence_ids: evidenceIds.size, unresolved_refutations: memory.core.unresolvedRefutations.length };
  const compacted: Record<string, number> = {};
  const add = (map: Record<string, number>, key: string) => { map[key] = (map[key] ?? 0) + 1; };
  // Preserve the latest reviewer feedback first, then fit runtime/contradicting evidence before historical details.
  const ordered = groups.sort((a, b) => a.rank - b.rank || b.start - a.start);
  const digested = new Set<string>();
  const select = (group: Group) => {
    if (group.kind === "critical_tool_pairs" && group.evidenceIds.length > 0 && group.evidenceIds.every((id) => digested.has(id))) {
      selected.set(group.start, group.compact);
      if (estimate(selected) <= actualTarget) { add(compacted, "already_in_evidence_digest"); return; }
      selected.delete(group.start);
      add(compacted, "critical_tool_pairs_omitted");
      return;
    }
    selected.set(group.start, group.indexes.map((index) => messages[index]!));
    if (estimate(selected) <= actualTarget) { add(kept, group.kind); return; }
    if (group.compact.length > 0) {
      selected.set(group.start, group.compact);
      if (estimate(selected) <= actualTarget) { add(compacted, group.kind + "_summarized"); return; }
    }
    selected.delete(group.start);
    add(compacted, group.kind + "_omitted");
  };
  for (const group of ordered.filter((item) => item.rank === 0)) select(group);
  for (const detail of memory.details) {
    details.push(detail);
    if (estimate(selected) > actualTarget) { details.pop(); add(compacted, "evidence_details_omitted"); }
    else { add(kept, "evidence_details"); digested.add(detail.id); }
  }
  for (const group of ordered.filter((item) => item.rank !== 0)) select(group);
  const audit: ProjectionAudit = { trigger: Object.keys(compacted).length === 0 ? "state_projection" : engineTrigger,
    before: Math.max(before, meter.estimate([...messages, render(selected).at(-1)!] as Message[]).guarded), after: estimate(selected), kept, compacted,
    critical: { expected: [...evidenceIds], retained: [...evidenceIds], refutations: memory.core.unresolvedRefutations,
      retainedRefutations: memory.core.unresolvedRefutations } };
  return { messages: render(selected), audit };
}
