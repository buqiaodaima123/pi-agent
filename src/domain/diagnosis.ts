import { compile } from "@earendil-works/pi-schema";
import { independentSources, logSignalText, type Evidence, type EvidenceKind, type LogSignal } from "./evidence.js";
import { evidenceTouchesService, hypothesisStatus, mechanismEvidence, openRefutations, type InvestigationState } from "./investigation.js";

export const VERDICTS = ["diagnosed", "inconclusive", "no_anomaly"] as const;
export const MECHANISMS = [
  "dependency_unavailable",
  "dependency_latency",
  "database_lock",
  "schema_code_mismatch",
  "other",
] as const;
export const ASSESSMENTS = ["observed", "inferred"] as const;
export const DISPOSITIONS = ["possible", "contradicted"] as const;

export type Verdict = (typeof VERDICTS)[number];
export type Mechanism = (typeof MECHANISMS)[number];

export interface RootCause {
  readonly hypothesisId?: string;
  readonly service: string;
  readonly mechanism: Mechanism;
  readonly explanation: string;
  readonly evidenceIds: readonly string[];
}

export interface Diagnosis {
  readonly schemaVersion: "1";
  readonly verdict: Verdict;
  readonly summary: string;
  readonly affectedServices: readonly string[];
  readonly rootCause: RootCause | null;
  readonly findings: readonly {
    readonly statement: string;
    readonly assessment: (typeof ASSESSMENTS)[number];
    readonly evidenceIds: readonly string[];
  }[];
  readonly alternatives: readonly {
    readonly explanation: string;
    readonly disposition: (typeof DISPOSITIONS)[number];
    readonly evidenceIds: readonly string[];
  }[];
  readonly hypotheses?: readonly {
    readonly id?: string;
    readonly service?: string;
    readonly mechanism?: Mechanism;
    readonly status?: "open" | "supported" | "challenged" | "excluded";
    readonly explanation: string;
    readonly supportEvidenceIds: readonly string[];
    readonly refuteEvidenceIds: readonly string[];
  }[];
  readonly missingEvidence: readonly string[];
  readonly nextActions: readonly {
    readonly action: string;
    readonly rationale: string;
    readonly evidenceIds: readonly string[];
    readonly requiresHuman: true;
  }[];
}

const evidenceListSchema = {
  type: "array",
  items: { type: "string", minLength: 1, maxLength: 100 },
  minItems: 0,
  maxItems: 20,
} as const;

export const diagnosisJsonSchema = {
  type: "object",
  additionalProperties: false,
  required: ["schemaVersion", "verdict", "summary", "affectedServices", "rootCause", "findings", "alternatives", "missingEvidence", "nextActions"],
  properties: {
    schemaVersion: { const: "1" },
    verdict: { enum: [...VERDICTS] },
    summary: { type: "string", minLength: 1, maxLength: 2000 },
    affectedServices: { type: "array", items: { type: "string", minLength: 1, maxLength: 100 }, minItems: 1, maxItems: 10 },
    rootCause: {
      oneOf: [
        { type: "null" },
        {
          type: "object",
          additionalProperties: false,
          required: ["service", "mechanism", "explanation", "evidenceIds"],
          properties: {
            service: { type: "string", minLength: 1, maxLength: 100 },
            hypothesisId: { type: "string", pattern: "^H[1-6]$" },
            mechanism: { enum: [...MECHANISMS] },
            explanation: { type: "string", minLength: 1, maxLength: 1000 },
            evidenceIds: evidenceListSchema,
          },
        },
      ],
    },
    findings: {
      type: "array",
      maxItems: 20,
      items: {
        type: "object",
        additionalProperties: false,
        required: ["statement", "assessment", "evidenceIds"],
        properties: {
          statement: { type: "string", minLength: 1, maxLength: 1000 },
          assessment: { enum: [...ASSESSMENTS] },
          evidenceIds: evidenceListSchema,
        },
      },
    },
    alternatives: {
      type: "array",
      maxItems: 10,
      items: {
        type: "object",
        additionalProperties: false,
        required: ["explanation", "disposition", "evidenceIds"],
        properties: {
          explanation: { type: "string", minLength: 1, maxLength: 1000 },
          disposition: { enum: [...DISPOSITIONS] },
          evidenceIds: evidenceListSchema,
        },
      },
    },
    hypotheses: {
      type: "array", maxItems: 6,
      items: {
        type: "object", additionalProperties: false,
        required: ["explanation", "supportEvidenceIds", "refuteEvidenceIds"],
        properties: {
          explanation: { type: "string", minLength: 1, maxLength: 500 },
          id: { type: "string", pattern: "^H[1-6]$" },
          service: { type: "string", minLength: 1, maxLength: 100 },
          mechanism: { enum: [...MECHANISMS] },
          status: { enum: ["open", "supported", "challenged", "excluded"] },
          supportEvidenceIds: evidenceListSchema,
          refuteEvidenceIds: evidenceListSchema,
        },
      },
    },
    missingEvidence: { type: "array", maxItems: 10, items: { type: "string", minLength: 1, maxLength: 300 } },
    nextActions: {
      type: "array",
      maxItems: 10,
      items: {
        type: "object",
        additionalProperties: false,
        required: ["action", "rationale", "evidenceIds", "requiresHuman"],
        properties: {
          action: { type: "string", minLength: 1, maxLength: 500 },
          rationale: { type: "string", minLength: 1, maxLength: 500 },
          evidenceIds: evidenceListSchema,
          requiresHuman: { const: true },
        },
      },
    },
  },
} as const;

const checkDiagnosis = compile(diagnosisJsonSchema as never);
export const DIAGNOSIS_SCHEMA_VERSION = "diagnosis-v1";
export const INVESTIGATION_VALIDATION_VERSION = "hypothesis-evidence-v1";

export interface ValidationIssue {
  readonly path: string;
  readonly keyword: string;
  readonly message: string;
}

export interface DiagnosisContext {
  readonly runId: string;
  readonly environment: string;
  readonly window: { readonly start: string; readonly end: string };
  readonly allowedServices: readonly string[];
  readonly primaryService?: string;
  readonly evidence: readonly Evidence[];
  readonly investigation?: InvestigationState;
  readonly latencyConcern?: boolean;
  /** 从事件继承、仍有效的证据（追问场景） */
  readonly inheritedEvidence?: readonly Evidence[];
}

export interface DiagnosisValidationResult {
  readonly ok: boolean;
  readonly issues: readonly ValidationIssue[];
  readonly diagnosis: Diagnosis | null;
  readonly failure?: "schema" | "content";
}

export function summarizeDiagnosisReview(raw: unknown, result?: DiagnosisValidationResult) {
  const verdict = typeof raw === "object" && raw !== null ? Reflect.get(raw, "verdict") : undefined;
  const knownVerdict = VERDICTS.find((value) => value === verdict) ?? null;
  const draft = result && result.failure !== "schema" && knownVerdict === "diagnosed" ? (raw as Diagnosis).rootCause : null;
  const issues = result?.issues.map(({ path, keyword }) => ({ path, keyword })) ?? [{ path: "", keyword: "parse" }];
  return { verdict: knownVerdict, root: draft === null ? null : { hypothesisId: draft.hypothesisId, service: draft.service,
    mechanism: draft.mechanism, evidenceIds: draft.evidenceIds }, passed: result?.ok === true,
    rootReady: draft !== null && !issues.some((item) => item.path.startsWith("/rootCause")), issues };
}

function referenceIssue(item: Evidence | undefined, id: string, path: string, context: DiagnosisContext): ValidationIssue | undefined {
  if (item === undefined) return { path, keyword: "reference", message: "证据不存在或已失效：" + id };
  if (!context.allowedServices.includes(item.service)) return { path, keyword: "scope", message: "证据服务越界：" + item.service };
  if (item.environment !== context.environment) return { path, keyword: "scope", message: "证据环境越界：" + id };
  if (item.temporalScope === "incident_window" && item.window !== undefined) {
    const start = new Date(item.window.start).getTime();
    const end = new Date(item.window.end).getTime();
    if (Number.isFinite(start) && Number.isFinite(end) && (end < Date.parse(context.window.start) || start > Date.parse(context.window.end))) {
      return { path, keyword: "window", message: "证据时间窗与本次 run 不重叠：" + id };
    }
  }
}

export function projectHypotheses(state: InvestigationState): NonNullable<Diagnosis["hypotheses"]> {
  return state.hypotheses.map((item) => ({
    id: item.id, service: item.service, mechanism: item.mechanism, status: hypothesisStatus(item), explanation: item.claim,
    supportEvidenceIds: item.assessments.filter((entry) => entry.relation === "supports").map((entry) => entry.evidenceId),
    refuteEvidenceIds: item.assessments.filter((entry) => entry.relation === "refutes").map((entry) => entry.evidenceId),
  }));
}

/** §6.4 校验：结构 → 引用存在性 → 服务/时间一致性 → verdict 专属规则 */
export function validateDiagnosis(raw: unknown, context: DiagnosisContext): DiagnosisValidationResult {
  const parsed = checkDiagnosis.validate(raw);
  if (!parsed.ok) {
    return {
      ok: false,
      issues: parsed.errors.map((error) => ({ path: error.path, keyword: error.keyword, message: error.message })),
      diagnosis: null,
      failure: "schema",
    };
  }

  const draft = parsed.value as Diagnosis;
  const diagnosis = context.investigation === undefined ? draft : { ...draft, hypotheses: projectHypotheses(context.investigation) };
  const issues: ValidationIssue[] = [];
  const pool = [...context.evidence, ...(context.inheritedEvidence ?? [])];
  const byId = new Map(pool.map((item) => [item.id, item]));

  const referenced = new Set<string>();
  for (const service of diagnosis.affectedServices) {
    if (!context.allowedServices.includes(service)) {
      issues.push({ path: "/affectedServices", keyword: "scope", message: "影响服务越界：" + service });
    }
  }
  const addRefs = (ids: readonly string[], path: string): void => {
    for (const id of ids) {
      referenced.add(id);
      const issue = referenceIssue(byId.get(id), id, path, context);
      if (issue) issues.push(issue);
    }
  };

  if (diagnosis.rootCause !== null && diagnosis.verdict !== "diagnosed") addRefs(diagnosis.rootCause.evidenceIds, "/rootCause/evidenceIds");
  diagnosis.findings.forEach((finding, index) => {
    const path = "/findings/" + index + "/evidenceIds";
    addRefs(finding.evidenceIds, path);
    if (finding.assessment === "observed" && finding.evidenceIds.length === 0) {
      issues.push({ path, keyword: "evidence", message: "直接观测必须引用证据" });
    }
  });
  diagnosis.alternatives.forEach((alternative, index) => {
    const path = "/alternatives/" + index + "/evidenceIds";
    addRefs(alternative.evidenceIds, path);
    if (alternative.disposition === "contradicted" && alternative.evidenceIds.length === 0) {
      issues.push({ path, keyword: "evidence", message: "排除候选根因必须引用反证" });
    }
  });
  diagnosis.hypotheses?.forEach((hypothesis, index) => {
    const path = "/hypotheses/" + index;
    addRefs(hypothesis.supportEvidenceIds, path + "/supportEvidenceIds");
    addRefs(hypothesis.refuteEvidenceIds, path + "/refuteEvidenceIds");
    if (hypothesis.supportEvidenceIds.some((id) => hypothesis.refuteEvidenceIds.includes(id))) {
      issues.push({ path, keyword: "contradictory_reference", message: "同一条证据不能同时作为该假设的支持和反证" });
    }
  });
  diagnosis.nextActions.forEach((action, index) => addRefs(action.evidenceIds, "/nextActions/" + index + "/evidenceIds"));

  if (diagnosis.verdict === "diagnosed") {
    if (diagnosis.rootCause === null) {
      issues.push({ path: "/rootCause", keyword: "required", message: "diagnosed 必须给出 rootCause" });
    } else issues.push(...reviewRootCause(diagnosis.rootCause, context, byId).issues);
    if (diagnosis.findings.length === 0) {
      issues.push({ path: "/findings", keyword: "minItems", message: "diagnosed 至少需要一条 finding" });
    }
  }

  if (diagnosis.verdict === "inconclusive" && diagnosis.rootCause !== null) {
    issues.push({ path: "/rootCause", keyword: "forbidden", message: "inconclusive 不能同时声称已确定根因" });
  }

  if (diagnosis.verdict === "no_anomaly") {
    if (diagnosis.rootCause !== null) {
      issues.push({ path: "/rootCause", keyword: "forbidden", message: "no_anomaly 不应给出根因" });
    }
    const scoped = context.evidence.filter((item) => item.temporalScope === "incident_window" && item.window !== undefined &&
      item.environment === context.environment && item.service === (context.primaryService ?? diagnosis.affectedServices[0]) &&
      Date.parse(item.window.start) <= Date.parse(context.window.end) && Date.parse(item.window.end) >= Date.parse(context.window.start));
    const metric = (item: Evidence) => item.facts as { metric?: string; operation?: string; min?: number; max?: number;
      sampleCount?: number; coveredWindow?: boolean } | null;
    const traces = (item: Evidence) => {
      const facts = item.facts as { traces?: Array<{ error: boolean; durationMs?: number }>; spans?: Array<{ error: boolean; durationMs?: number }> } | null;
      return facts?.traces ?? facts?.spans ?? [];
    };
    const cited = scoped.filter((item) => referenced.has(item.id));
    const coversWindow = (item: Evidence) => Date.parse(item.window!.start) <= Date.parse(context.window.start) &&
      Date.parse(item.window!.end) >= Date.parse(context.window.end);
    const covered = cited.filter(coversWindow);
    const hasHealthyMetrics = covered.some((item) => metric(item)?.metric === "http_error_rate" && !metric(item)?.operation &&
      metric(item)?.max === 0 && metric(item)?.coveredWindow &&
      (metric(item)?.sampleCount ?? 0) >= 2) &&
      covered.some((item) => metric(item)?.metric === "http_request_rate" && !metric(item)?.operation &&
        metric(item)?.coveredWindow && (metric(item)?.min ?? 0) > 0);
    const hasHealthyTraces = covered.some((item) => item.tool === "find_traces" && traces(item).length >= 2 &&
      Object.values((item.facts as { selection?: Record<string, unknown> } | null)?.selection ?? {}).every((value) => value === undefined) &&
      traces(item).every((sample) => sample.error === false));
    const contradictory = scoped.some((item) => (metric(item)?.metric === "http_error_rate" && (metric(item)?.max ?? 0) > 0) ||
      traces(item).some((sample) => sample.error === true) ||
      (context.latencyConcern === true && (traces(item).some((sample) => (sample.durationMs ?? 0) >= 1_000) ||
        (metric(item)?.metric === "http_latency_p95" && (metric(item)?.max ?? 0) >=
          ((item.facts as { unit?: string })?.unit === "milliseconds" ? 1_000 : 1)))) ||
      (item.kind === "log" && (item.facts as { hits?: Array<{ severity?: string }> } | null)?.hits?.some((hit) => /^ERROR|^FATAL/i.test(hit.severity ?? ""))));
    if (contradictory || (!hasHealthyMetrics && !hasHealthyTraces)) {
      issues.push({ path: "/verdict", keyword: "evidence", message: "no_anomaly 需要告警服务全窗口的成功样本，且已采集证据中没有相反信号；否则请报告证据不足" });
    }
  }

  return { ok: issues.length === 0, issues, diagnosis: issues.length === 0 ? diagnosis : null,
    ...(issues.length ? { failure: "content" } : {}) };
}

const runtimeEvidenceKinds = new Set<EvidenceKind>(["metric", "log", "trace", "database"]);

export function reviewRootCause(root: RootCause, context: DiagnosisContext,
  evidence: ReadonlyMap<string, Evidence> = new Map([...context.evidence, ...(context.inheritedEvidence ?? [])].map((item) => [item.id, item]))) {
  const issues: ValidationIssue[] = [];
  const reject = (keyword: string, message: string, path = "/rootCause/evidenceIds") => issues.push({ path, keyword, message });
  for (const id of root.evidenceIds) {
    const issue = referenceIssue(evidence.get(id), id, "/rootCause/evidenceIds", context);
    if (issue) issues.push(issue);
  }
  if (root.evidenceIds.length < 2) reject("minItems", "根因至少需要 2 条证据");
  if (!context.allowedServices.includes(root.service)) reject("scope", "根因服务不在允许集合内：" + root.service, "/rootCause/service");
  const selected = root.evidenceIds.flatMap((id) => { const item = evidence.get(id); return item === undefined ? [] : [item]; });
  const kinds = new Set(selected.map((item) => item.kind));
  if (kinds.size < 2) reject("complementary", "根因需要两类互补证据，当前只有：" + [...kinds].join(","));
  const runtime = selected.filter((item) => item.temporalScope === "incident_window" && item.window !== undefined && runtimeEvidenceKinds.has(item.kind));
  if (runtime.length === 0) reject("runtime", "根因缺少对应窗口的运行证据，请补充取证或改判 inconclusive");
  else if (!runtime.some((item) => evidenceTouchesService(item, root.service))) reject("service_link", "运行证据中没有根因服务或指向该服务的线索");
  const hypothesisReview = context.investigation === undefined ? null : reviewRootHypothesis(root, context.investigation, evidence, issues);
  return { ready: issues.length === 0, issues, kinds: [...kinds], hypothesisReview };
}

function reviewRootHypothesis(root: RootCause, state: InvestigationState, evidence: ReadonlyMap<string, Evidence>, issues: ValidationIssue[]) {
  const reject = (keyword: string, message: string, path = "/rootCause/evidenceIds") => issues.push({ path, keyword, message });
  const hypothesis = state.hypotheses.find((item) => item.id === root.hypothesisId);
  if (!hypothesis || hypothesis.exclusion !== undefined || hypothesis.service !== root.service || hypothesis.mechanism !== root.mechanism) {
    reject("hypothesis", "根因必须引用同服务、同机制的活动假设", "/rootCause/hypothesisId");
    return null;
  }
  const refutations = openRefutations(hypothesis);
  if (refutations.length > 0) reject("refutation", "根因假设尚有未解决的反证 " + refutations.map((item) => item.evidenceId).join(", "));
  const assessments = new Map(hypothesis.assessments.map((item) => [item.evidenceId, item]));
  const awaitingReview = [...new Set(state.probes.filter((probe) => probe.hypothesisId === hypothesis.id)
    .flatMap((probe) => probe.evidenceIds).filter((id) => !assessments.has(id) || assessments.get(id)?.relation === "undetermined"))];
  if (awaitingReview.length > 0) reject("unreviewed", "请先判断本假设收集的证据 " + [...new Set(awaitingReview)].join(", "));

  const selected = root.evidenceIds.flatMap((id) => {
    const item = evidence.get(id);
    if (!item || assessments.get(id)?.relation !== "supports") {
      reject("support", "根因只能引用当前假设的支持证据 " + id);
      return [];
    }
    return [item];
  });
  const direct = selected.filter((item) => mechanismEvidence(hypothesis, item) === "direct");
  if (direct.length === 0) reject("mechanism", "缺少直接表明该服务和机制的运行信号");
  const pairs = compatibleEvidencePairs(hypothesis, selected);
  if (direct.length > 0 && pairs.length === 0) {
    reject("corroboration", "缺少来自另一数据源、能印证该机制的证据");
    const alternatives = direct.flatMap((primary) => selected
      .filter((item) => item.kind !== primary.kind && mechanismEvidence(hypothesis, item) !== "context")
      .map((item) => independentSources(primary, item)));
    if (alternatives.length > 0) {
      if (alternatives.includes(true)) {
        reject("causal_alignment", "已有独立来源，但它们尚未在相关操作、对象或观察时间上印证同一机制");
      } else {
        reject("source_independence", "候选证据来自同一数据源或同一原始链路，不能独立佐证");
      }
    }
  }
  if (pairs.length === 0) {
    const unavailable = [...new Set(state.probes.filter((probe) => probe.hypothesisId === hypothesis.id && probe.errorCode === "DATA_NOT_READY")
      .map((probe) => probe.tool))];
    if (unavailable.length) reject("observability", "本假设的查询未取得所需采样：" + unavailable.join(", ") + "；如无法通过其他来源补齐，请说明缺失的数据");
  }
  const rivals = state.hypotheses.filter((item) => item.id !== hypothesis.id && item.exclusion === undefined &&
    item.assessments.some((entry) => {
      const fact = evidence.get(entry.evidenceId);
      return entry.relation === "supports" && fact !== undefined && mechanismEvidence(item, fact) === "direct";
    }));
  if (rivals.length) reject("competing_hypothesis", "竞争假设 " + rivals.map((item) => item.id).join(", ") + " 也有直接证据，仍需区分候选根因", "/rootCause/hypothesisId");
  return { awaitingReview, refutations: refutations.map((item) => item.evidenceId), rivals: rivals.map((item) => item.id),
    direct: direct.map((item) => item.id), pairs };
}

/** Shared by readiness hints and final admission. A pair is only a signal until explicitly reviewed. */
export function compatibleEvidencePairs(hypothesis: Pick<RootCause, "service" | "mechanism">, evidence: readonly Evidence[]) {
  return evidence.filter((item) => mechanismEvidence(hypothesis, item) === "direct").flatMap((primary) => evidence
    .filter((item) => item.kind !== primary.kind && independentSources(primary, item) &&
      mechanismEvidence(hypothesis, item) !== "context" && corroboratesMechanism(hypothesis, primary, item, evidence))
    .map((item) => [primary.id, item.id] as const));
}

function corroboratesMechanism(hypothesis: Pick<RootCause, "service" | "mechanism">, primary: Evidence, secondary: Evidence, selected: readonly Evidence[]): boolean {
  const { mechanism, service } = hypothesis;
  if (primary.window && secondary.window && (Date.parse(primary.window.start) > Date.parse(secondary.window.end) ||
    Date.parse(secondary.window.start) > Date.parse(primary.window.end))) return false;
  if (mechanism === "dependency_latency" && secondary.kind === "metric") {
    const { operation } = (secondary.facts ?? {}) as { operation?: string };
    if (operation !== undefined) {
      const { spans, verifiedSpanTiming } = (primary.facts ?? {}) as {
        spans?: { spanId: string; service: string; operation?: string; spanKind?: string; durationMs: number }[];
        verifiedSpanTiming?: { spanId: string; selfTimeMs: number }[];
      };
      return spans?.some((span) => span.service === service && span.spanKind === "server" &&
        span.operation?.replace(/^[A-Z]+ /, "") === operation && verifiedSpanTiming?.some((timing) =>
          timing.spanId === span.spanId && timing.selfTimeMs >= 1_000 && timing.selfTimeMs > span.durationMs / 2)) ?? false;
    }
  }
  if (mechanism !== "schema_code_mismatch" && mechanism !== "database_lock") return true;
  const logs = ((primary.facts as { hits?: LogSignal[] } | null)?.hits ?? []).map(logSignalText);
  if (mechanism === "database_lock") {
    type LockRow = { relation?: string | null; relation_schema?: string; at?: string; waiting_application?: string;
      waiting_trace_id?: string | null; waiting_ms?: number; wait_event_type?: string; waiting_pid?: number; blocking_pid?: number };
    if (primary.kind === "database" && secondary.kind === "trace") {
      const { rows } = primary.facts as { rows?: LockRow[] };
      const { traceId, linkedServiceCalls } = secondary.facts as { traceId?: string;
        linkedServiceCalls?: { error: boolean; service: string; startTimeMs: number; durationMs: number }[] };
      return rows?.some((row) => row.waiting_application === service && row.wait_event_type === "Lock" &&
        !!traceId && row.waiting_trace_id === traceId && row.waiting_pid !== row.blocking_pid &&
        typeof row.waiting_ms === "number" && linkedServiceCalls?.filter((call) => {
          const observedAt = Date.parse(row.at ?? "");
          return call.service === service && call.error && observedAt >= call.startTimeMs && observedAt <= call.startTimeMs + call.durationMs &&
            row.waiting_ms! >= Math.max(1_000, call.durationMs / 2);
        }).length === 1) ?? false;
    }
    const text = logs.join("\n");
    const facts = secondary.facts as { rows?: LockRow[] };
    type DatabaseSpan = { service: string; dbRelation?: string; dbLockSignal?: string; startTimeMs: number; durationMs: number; error: boolean };
    const correlated = new Set(((primary.facts as { hits?: (LogSignal & { traceId?: string })[] })?.hits ?? [])
      .filter((hit) => /lock timeout|could not obtain lock|\b55P03\b/i.test(logSignalText(hit))).map((hit) => hit.traceId).filter(Boolean));
    const spans = selected.filter((item) => item.source.backend === "jaeger" && item.tool === "get_trace")
      .flatMap((item) => {
        const trace = item.facts as { traceId: string; spans: DatabaseSpan[] };
        return trace.spans.filter((span) => correlated.has(trace.traceId) || item.id === primary.id && span.dbLockSignal)
          .map((span) => ({ ...span, traceId: trace.traceId }));
      });
    return facts.rows?.some((row) => {
      const relation = row.relation?.toLowerCase();
      const terms = text.toLowerCase().split(/[^a-z0-9_]+/);
      const observedAt = Date.parse(row.at ?? "");
      return !!relation && terms.includes(relation) ||
        row.waiting_application === service && spans.some((span) => span.service === service && span.error &&
          span.dbRelation === row.relation_schema + "." + relation && (!row.waiting_trace_id || row.waiting_trace_id === span.traceId) &&
          observedAt >= span.startTimeMs && observedAt <= span.startTimeMs + span.durationMs) ||
        [row.waiting_pid, row.blocking_pid].some((pid) => typeof pid === "number" && terms.includes(String(pid)));
    }) ?? false;
  }
  const column = logs.map((line) => /\bcolumn\s+["`]?([\w.]+)["`]?\s+does not exist/i.exec(line)?.[1])
    .find((name) => !!name)?.split(".").at(-1)?.toLowerCase();
  if (!column) return false;
  const facts = secondary.facts as { rows?: { column_name?: string }[]; text?: string; diff?: string; hits?: { text?: string }[] };
  if (secondary.kind === "database") return !!facts.rows?.length && !secondary.truncated &&
    !facts.rows.some((row) => row.column_name?.toLowerCase() === column);
  return [facts.text ?? "", facts.diff ?? "", ...(facts.hits ?? []).map((item) => item.text ?? "")]
    .some((text) => text.toLowerCase().split(/[^a-z0-9_]+/).includes(column));
}
