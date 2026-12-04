import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { Evidence } from "../domain/evidence.js";
import { hypothesisStatus, openRefutations, type InvestigationState } from "../domain/investigation.js";
import { limitUtf8, MAX_ERROR_BYTES } from "../tools/contracts.js";

const bytes = (value: unknown): number => Buffer.byteLength(JSON.stringify(value), "utf8");

export function investigationSection(state: InvestigationState, evidence: ReadonlyMap<string, Evidence>, limit: number): string {
  const hypotheses = state.hypotheses.map((item) => ({
    id: item.id, service: item.service, mechanism: item.mechanism, status: hypothesisStatus(item),
    claim: limitUtf8(item.claim, 122), revision: item.revision,
  }));
  const unresolved = state.hypotheses.filter((item) => item.exclusion === undefined)
    .flatMap((item) => openRefutations(item).map((entry) => [item.id, entry.evidenceId]));
  const review = state.probes.flatMap((probe) => probe.evidenceIds
    .filter((id) => !state.hypotheses.find((item) => item.id === probe.hypothesisId)?.assessments.some((entry) => entry.evidenceId === id))
    .map((id) => [probe.hypothesisId, id]));
  const assessments = state.hypotheses.flatMap((item) => item.assessments.map((entry) => ({ hypothesis: item.id, ...entry })));
  const prioritized = [...assessments.filter((item) => item.relation === "refutes" && !item.resolution),
    ...assessments.filter((item) => item.relation === "supports"), ...assessments.filter((item) => item.relation === "refutes" && item.resolution)];
  const section: {
    hypotheses: typeof hypotheses;
    unresolvedRefutations: string[][];
    pendingReview: string[][];
    keyEvidence: unknown[];
    recentProbes: unknown[];
    omitted: { unresolvedRefutations: number; pendingReview: number };
  } = { hypotheses, unresolvedRefutations: [], pendingReview: [], keyEvidence: [], recentProbes: [],
    omitted: { unresolvedRefutations: unresolved.length, pendingReview: review.length } };
  const addWhileFits = (target: unknown[], item: unknown) => {
    target.push(item);
    if (bytes(section) > limit) target.pop();
  };
  for (const refutation of unresolved) addWhileFits(section.unresolvedRefutations, refutation);
  section.omitted.unresolvedRefutations -= section.unresolvedRefutations.length;
  for (const item of prioritized.slice(0, 18)) {
    const source = evidence.get(item.evidenceId);
    addWhileFits(section.keyEvidence, {
      hypothesis: item.hypothesis, id: item.evidenceId, relation: item.relation, resolvedBy: item.resolution?.evidenceId,
      reason: limitUtf8(item.reason, 135),
      kind: source?.kind, summary: limitUtf8(source?.summary ?? item.reason, 160),
    });
  }
  for (const item of review) addWhileFits(section.pendingReview, item);
  section.omitted.pendingReview -= section.pendingReview.length;
  for (const probe of state.probes.slice(-4).reverse()) {
    addWhileFits(section.recentProbes, { hypothesis: probe.hypothesisId, tool: probe.tool, status: probe.status,
      question: limitUtf8(probe.question, 100), evidenceIds: probe.evidenceIds, error: probe.errorCode });
  }
  return JSON.stringify(section);
}

/** Model-side projection only. Keep request/result pairs intact and prefer the newest complete turns. */
export function compactContext(messages: AgentMessage[], maxBytes: number, summaries: ReadonlyMap<string, string>): AgentMessage[] {
  const compacted = messages.map((message): AgentMessage => {
    if (message.role !== "toolResult" || !message.isError) return message;
    const text = message.content.flatMap((block) => block.type === "text" ? [block.text] : []).join("\n");
    const details = message.details as { error?: { code?: string } } | undefined;
    return { ...message, content: [{ type: "text", text: limitUtf8(text, MAX_ERROR_BYTES) }],
      details: { ...(details?.error?.code ? { error: { code: limitUtf8(details.error.code, 80) } } : {}) } };
  });
  let total = bytes(compacted);
  if (total <= maxBytes) return compacted;
  for (let index = 0; index < compacted.length && total > maxBytes; index += 1) {
    const message = compacted[index]!;
    if (message.role !== "toolResult" || message.isError || message.toolName === "submit_diagnosis") continue;
    const summary = summaries.get(message.toolCallId);
    if (summary === undefined) continue;
    const replacement: AgentMessage = { ...message, content: [{ type: "text", text: summary }], details: undefined };
    const saved = bytes(message) - bytes(replacement);
    if (saved > 0) {
      compacted[index] = replacement;
      total -= saved;
    }
  }
  const assistants = compacted.flatMap((message, index) => message.role === "assistant" ? [index] : []);
  const removed = new Set<number>();
  for (const index of assistants.slice(0, -1)) {
    if (total <= maxBytes) break;
    const message = compacted[index]!;
    if (message.role !== "assistant") continue;
    const requested = message.content.flatMap((block) => block.type === "toolCall" ? [block.id] : []);
    const results = compacted.flatMap((item, resultIndex) => item.role === "toolResult" &&
      requested.includes(item.toolCallId) && resultIndex > index && !removed.has(resultIndex) ? [resultIndex] : []);
    if (requested.length !== results.length) continue;
    for (const oldIndex of [index, ...results]) {
      removed.add(oldIndex);
      total -= bytes(compacted[oldIndex]!) + 1;
    }
  }
  return compacted.filter((_message, index) => !removed.has(index));
}
