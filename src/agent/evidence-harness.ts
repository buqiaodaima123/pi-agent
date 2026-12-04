import { compatibleEvidencePairs, reviewRootCause, type DiagnosisContext } from "../domain/diagnosis.js";
import { evidenceTouchesService, hypothesisStatus, mechanismEvidence, type InvestigationState } from "../domain/investigation.js";
import type { Evidence } from "../domain/evidence.js";

export type EvidencePolicy = "off" | "review" | "progress";

export function auditHypotheses(state: InvestigationState, evidence: ReadonlyMap<string, Evidence>, scope: DiagnosisContext) {
  const trustedEvidence = [...evidence.values()].filter((item) => item.runId === scope.runId && item.environment === scope.environment &&
    scope.allowedServices.includes(item.service) && (item.window === undefined ||
      new Date(item.window.start).getTime() <= Date.parse(scope.window.end) && new Date(item.window.end).getTime() >= Date.parse(scope.window.start)));
  return state.hypotheses.filter((hypothesis) => hypothesis.exclusion === undefined).map((hypothesis) => {
    const classified = new Map(hypothesis.assessments.map((assessment) => [assessment.evidenceId, assessment.relation]));
    const linkedSupport = hypothesis.assessments.filter((item) => item.relation === "supports").map((item) => item.evidenceId);
    const root = { hypothesisId: hypothesis.id, service: hypothesis.service, mechanism: hypothesis.mechanism,
      explanation: hypothesis.claim, evidenceIds: linkedSupport };
    const audit = reviewRootCause(root, { ...scope, investigation: state }, evidence);
    const detail = audit.hypothesisReview!;
    const related = trustedEvidence.filter((item) => evidenceTouchesService(item, hypothesis.service) && mechanismEvidence(hypothesis, item) !== "context");
    const reusable = related.filter((item) => !classified.has(item.id) || classified.get(item.id) === "undetermined" || classified.get(item.id) === "context");
    const candidates = [...new Set([...linkedSupport, ...reusable.map((item) => item.id)])];
    const possiblePairs = compatibleEvidencePairs(hypothesis, related.filter((item) => candidates.includes(item.id)));
    const issues = [...new Set(audit.issues.map((issue) => issue.keyword))];
    return { id: hypothesis.id, service: hypothesis.service, mechanism: hypothesis.mechanism, status: hypothesisStatus(hypothesis),
      revision: hypothesis.revision, ready: audit.ready, issues, support: linkedSupport,
      met: { direct: detail.direct.length > 0, independent: detail.pairs.length > 0, reviewed: detail.awaitingReview.length === 0,
        noOpenRefutation: detail.refutations.length === 0, noRivalWithDirectSupport: detail.rivals.length === 0,
        scoped: !issues.some((issue) => ["scope", "reference", "window"].includes(issue)) },
      direct: detail.direct, readyPairs: detail.pairs, pending: detail.awaitingReview,
      reusable: reusable.map((item) => ({ id: item.id, kind: item.kind, signal: mechanismEvidence(hypothesis, item) })),
      possiblePairs, refutations: detail.refutations, conflicts: detail.rivals };
  });
}

export type HypothesisAudit = ReturnType<typeof auditHypotheses>[number];

export function auditProjection(audits: readonly HypothesisAudit[]) {
  return audits.map((audit) => ({ h: audit.id, ready: audit.ready, gaps: audit.issues,
    ...(audit.pending.length ? { review: audit.pending } : {}),
    ...(audit.readyPairs.length ? { use: audit.readyPairs[0] } : {}),
    ...(audit.possiblePairs.length && !audit.met.independent ? { checkPair: audit.possiblePairs[0] } : {}),
    ...(audit.reusable.length && !audit.possiblePairs.length ? { check: audit.reusable.slice(0, 2) } : {}),
    ...(audit.direct.length ? { direct: audit.direct.slice(0, 2) } : {}),
    ...(audit.refutations.length ? { refutations: audit.refutations } : {}),
    ...(audit.conflicts.length ? { rivals: audit.conflicts } : {}),
  }));
}

export class DiagnosisProgress {
  private prior = new Map<string, HypothesisAudit>();
  private readonly seenSignals = new Set<string>();
  private readonly seenResolutions = new Set<string>();
  private readonly seenExclusions = new Set<string>();
  private stalledRounds = 0;
  private broadProbes = 0;

  constructor(private readonly enabled: boolean) {}

  blockExploration(tool: string, args: Record<string, unknown>): string | undefined {
    if (!this.enabled || this.stalledRounds < 2) return;
    const broad = tool === "search_logs" && !args["text"] && !args["traceId"] ||
      tool === "find_traces" && !args["minDurationMs"] && !args["maxDurationMs"] && !args["operation"] && !args["status"] && !args["spanKind"];
    if (!broad) return;
    if (this.broadProbes >= 1) return "LOW_INFORMATION: 连续两轮无进展，本轮已进行一次宽泛查询。改用已有证据、区分假设的窄查询或独立来源。";
    this.broadProbes += 1;
  }

  complete(audits: readonly HypothesisAudit[], state: InvestigationState, evidence: ReadonlyMap<string, Evidence>, attempted: boolean,
    novelSignalIds: readonly string[] = []) {
    const reasons: string[] = [];
    const newEvidence: string[] = [];
    const discriminating = new Set([...novelSignalIds, ...audits.flatMap((audit) => [...audit.direct, ...audit.reusable.map(({ id }) => id),
      ...audit.possiblePairs.flat(), ...audit.readyPairs.flat()])]);
    for (const id of discriminating) {
      const item = evidence.get(id);
      if (!item) continue;
      const key = [item.kind, item.source.backend, item.service, item.contentHash].join(":");
      if (!this.seenSignals.has(key)) { this.seenSignals.add(key); newEvidence.push(id); }
    }
    if (newEvidence.length) reasons.push("new_mechanism_evidence");
    for (const audit of audits) {
      const before = this.prior.get(audit.id);
      const usable = new Set([...audit.direct, ...audit.possiblePairs.flat(), ...audit.readyPairs.flat()]);
      if (audit.support.some((id) => usable.has(id) && !before?.support.includes(id))) reasons.push("supported_evidence_linked");
      if (before && audit.revision > before.revision && (audit.direct.length || audit.possiblePairs.length)) reasons.push("evidence_backed_revision");
      if (before && Object.entries(audit.met).some(([key, yes]) => yes && !before.met[key as keyof typeof before.met])) reasons.push("new_audit_condition");
      if (audit.ready && !before?.ready) reasons.push("root_ready");
    }
    for (const hypothesis of state.hypotheses) {
      if (hypothesis.exclusion !== undefined && !this.seenExclusions.has(hypothesis.id)) {
        this.seenExclusions.add(hypothesis.id); reasons.push("candidate_excluded");
      }
      for (const assessment of hypothesis.assessments) if (assessment.resolution !== undefined) {
        const key = hypothesis.id + ":" + assessment.evidenceId;
        if (!this.seenResolutions.has(key)) { this.seenResolutions.add(key); reasons.push("refutation_resolved"); }
      }
    }
    this.prior = new Map(audits.map((audit) => [audit.id, audit]));
    this.stalledRounds = reasons.length ? 0 : attempted && audits.length ? this.stalledRounds + 1 : this.stalledRounds;
    this.broadProbes = 0;
    return { reasons: [...new Set(reasons)], newEvidence, stalledRounds: this.stalledRounds };
  }
}
