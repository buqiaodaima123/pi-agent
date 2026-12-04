import type { CaseSpec } from "../lab/cases.js";
import type { Diagnosis, summarizeDiagnosisReview } from "../src/domain/diagnosis.js";
import { independentSources, logSignalText, type Evidence, type LogSignal } from "../src/domain/evidence.js";
import type { InvestigationState } from "../src/domain/investigation.js";

type Role = "direct" | "independent";
export type ReviewAttempt = { turn: number } & ReturnType<typeof summarizeDiagnosisReview>;

/** Held-out annotations derived from the lab oracles. This module is only imported after the run. */
export function labelEvidence(spec: CaseSpec, item: Evidence): Role | null {
  const facts = item.facts as { hits?: (LogSignal & { text?: string })[]; spans?: { service: string; operation: string; durationMs: number;
      statusCode?: string | null; error: boolean; dbRelation?: string; dbLockSignal?: string }[];
    metric?: string; unit?: string; max?: number; operation?: string; requestCount?: number; view?: string;
    rows?: { column_name?: string; waiting_pid?: number; blocking_pid?: number; waiting_application?: string; relation?: string }[];
    samples?: { instances?: { running: boolean; state: string }[] }[];
    linkedServiceCalls?: { service: string; operation: string; error: boolean; durationMs: number }[];
    text?: string; diff?: string } | null;
  if (!facts) return null;
  const runtime = item.temporalScope === "incident_window" && item.window !== undefined;
  const log = (facts.hits ?? []).map(logSignalText).join("\n");
  if (spec.id === "T01") {
    if (runtime && item.kind === "log" && /payment/i.test(log) && /connection refused|(?:code = |grpc.*)unavailable|ECONNREFUSED/i.test(log)) return "direct";
    if (runtime && item.kind === "trace" && facts.spans?.some((span) => /PaymentService\/Charge/i.test(span.operation) && span.error)) {
      return facts.spans.some((span) => /PaymentService\/Charge/i.test(span.operation) && /^(14|UNAVAILABLE)$/i.test(span.statusCode ?? "")) ? "direct" : null;
    }
    if (runtime && item.service === "payment" && item.source.backend === "docker-runtime" && facts.metric === "service_runtime" &&
      (facts.samples?.filter(({ instances }) => instances?.length && instances.every((instance) =>
        instance.running === false && ["exited", "dead"].includes(instance.state))).length ?? 0) >= 2) return "independent";
  }
  if (spec.id === "T03" && runtime && item.service === "shipping") {
    if (item.kind === "trace" && facts.spans?.some((span) => span.service === "shipping" && /ship-order/i.test(span.operation) && span.durationMs >= 6_000)) return "direct";
    if (item.kind === "log" && /delaying international shipment/i.test(log)) return "independent";
    const milliseconds = (facts.max ?? 0) * (facts.unit === "seconds" ? 1_000 : 1);
    if (item.kind === "metric" && facts.metric === "http_latency_p95" && facts.operation === "/ship-order" &&
      (facts.requestCount ?? 0) >= 2 && milliseconds >= 6_000) return "independent";
  }
  if (spec.id === "T05" && item.service === "product-catalog") {
    if (runtime && item.kind === "log" && /42703/.test(log) && /\bmarketing_title\b/.test(log)) return "direct";
    if (item.kind === "code" && item.source.revision === spec.patchSha && [facts.text, facts.diff, ...(facts.hits ?? []).map((hit) => hit.text)]
      .some((value) => /\bmarketing_title\b/.test(value ?? ""))) return "independent";
    if (item.kind === "database" && facts.view === "schema" && !item.truncated && facts.rows?.some((row) => row.column_name === "id") &&
      !facts.rows.some((row) => row.column_name === "marketing_title")) return "independent";
  }
  if (spec.id === "T04" && item.service === "product-catalog") {
    if (runtime && item.kind === "log" && /(?:55P03|lock timeout|waiting for (?:a )?lock)/i.test(log)) return "direct";
    if (runtime && item.kind === "trace" && facts.spans?.some((span) => span.service === item.service &&
      span.dbRelation === "catalog.products" && span.dbLockSignal === "lock_timeout" && span.error)) return "direct";
    if (runtime && item.kind === "trace" && facts.linkedServiceCalls?.some((call) => call.service === item.service &&
      /\/(?:GetProduct|ListProducts|SearchProducts)$/.test(call.operation) && call.error && call.durationMs >= 4_000)) return "direct";
    if (runtime && item.kind === "database" && facts.view === "locks" && facts.rows?.some((row) =>
      row.waiting_pid && row.blocking_pid && row.waiting_application === item.service && row.relation === "products")) return "independent";
  }
  return null;
}

export function assessBenchmarkEvidence(spec: CaseSpec, evidence: readonly Evidence[], diagnosis: Diagnosis | undefined, state: InvestigationState | undefined,
  reviews: readonly ReviewAttempt[], window: { start: string; end: string }) {
  const labelled = ["T01", "T03", "T04", "T05"].includes(spec.id) ? evidence.flatMap((item) => {
    if (item.environment !== "lab" || (item.window !== undefined &&
      (new Date(item.window.start).getTime() < Date.parse(window.start) || new Date(item.window.end).getTime() > Date.parse(window.end)))) return [];
    const role = labelEvidence(spec, item);
    return role === null ? [] : [{ id: item.id, role, backend: item.source.backend, kind: item.kind }];
  }) : null;
  const root = diagnosis?.rootCause;
  const correctClaim = root != null && root.service === spec.goldRootService && root.mechanism === spec.goldMechanism;
  const cited = labelled?.filter((item) => root?.evidenceIds.includes(item.id)) ?? [];
  const byId = new Map(evidence.map((item) => [item.id, item]));
  const independentPair = (items: typeof cited) => items.some((direct) => direct.role === "direct" &&
    items.some((other) => other.role === "independent" && independentSources(byId.get(direct.id)!, byId.get(other.id)!)));
  const rootHypotheses = state?.hypotheses.filter((item) => item.exclusion === undefined && item.service === spec.goldRootService && item.mechanism === spec.goldMechanism);
  const correctlyLinked = labelled && rootHypotheses ? labelled.filter((item) => rootHypotheses.some((hypothesis) =>
    hypothesis.assessments.some((assessment) => assessment.evidenceId === item.id && assessment.relation === "supports"))).map((item) => item.id) : null;
  const refutations = state?.hypotheses.flatMap((hypothesis) => hypothesis.assessments.filter((item) => item.relation === "refutes")
    .map((item) => ({ hypothesis: hypothesis.id, id: item.evidenceId, resolvedBy: item.resolution?.evidenceId ?? null, excluded: hypothesis.exclusion !== undefined })));
  const rootRejections = reviews.filter((review) => review.verdict === "diagnosed" && !review.passed && !review.rootReady);
  const reasons = rootRejections.flatMap((review) => [...new Set(review.issues.map((issue) => issue.keyword))]);
  return { annotation: labelled === null ? null : "fixture-signals-v2", expectedRoles: labelled === null ? null : 2,
    acquiredRoles: labelled === null ? null : independentPair(labelled) ? 2 : Math.min(1, labelled.length), labelled, correctlyLinked,
    independentlyCorroborated: labelled === null ? null : correctClaim && independentPair(cited),
    unsupportedConclusion: root == null || labelled === null ? null : !correctClaim || !independentPair(cited),
    firstReadyDraftTurn: reviews.find((item) => item.rootReady)?.turn ?? null,
    firstAcceptedRootTurn: reviews.find((item) => item.passed && item.verdict === "diagnosed")?.turn ?? null,
    firstAcceptedTurn: reviews.find((item) => item.passed)?.turn ?? null,
    rootRejections: rootRejections.length, rejectionReasons: Object.fromEntries([...new Set(reasons)].map((reason) => [reason, reasons.filter((item) => item === reason).length])),
    refutations: refutations ?? null, reviews };
}
