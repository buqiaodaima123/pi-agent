import { compile } from "@earendil-works/pi-schema";
import type { Evidence, EvidenceKind } from "./evidence.js";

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
  readonly evidence: readonly Evidence[];
  /** 从事件继承、仍有效的证据（追问场景） */
  readonly inheritedEvidence?: readonly Evidence[];
}

export interface DiagnosisValidationResult {
  readonly ok: boolean;
  readonly issues: readonly ValidationIssue[];
  readonly diagnosis: Diagnosis | null;
}

function kindOf(evidence: readonly Evidence[], id: string): EvidenceKind | null {
  const found = evidence.find((item) => item.id === id);
  return found === undefined ? null : found.kind;
}

/** §6.4 校验：结构 → 引用存在性 → 服务/时间一致性 → verdict 专属规则 */
export function validateDiagnosis(raw: unknown, context: DiagnosisContext): DiagnosisValidationResult {
  const parsed = checkDiagnosis.validate(raw);
  if (!parsed.ok) {
    return {
      ok: false,
      issues: parsed.errors.map((error) => ({ path: error.path, keyword: error.keyword, message: error.message })),
      diagnosis: null,
    };
  }

  const diagnosis = parsed.value as Diagnosis;
  const issues: ValidationIssue[] = [];
  const pool = [...context.evidence, ...(context.inheritedEvidence ?? [])];
  const byId = new Map(pool.map((item) => [item.id, item]));

  const referenced = new Set<string>();
  const addRefs = (ids: readonly string[], path: string): void => {
    for (const id of ids) {
      referenced.add(id);
      const evidence = byId.get(id);
      if (evidence === undefined) {
        issues.push({ path, keyword: "reference", message: "证据不存在或已失效：" + id });
        continue;
      }
      if (!context.allowedServices.includes(evidence.service)) {
        issues.push({ path, keyword: "scope", message: "证据服务越界：" + evidence.service });
      }
      if (evidence.temporalScope === "incident_window" && evidence.window !== undefined) {
        const start = Date.parse(evidence.window.start);
        const end = Date.parse(evidence.window.end);
        const runStart = Date.parse(context.window.start);
        const runEnd = Date.parse(context.window.end);
        if (Number.isFinite(start) && Number.isFinite(end) && (end < runStart || start > runEnd)) {
          issues.push({ path, keyword: "window", message: "证据时间窗与本次 run 不重叠：" + id });
        }
      }
    }
  };

  if (diagnosis.rootCause !== null) addRefs(diagnosis.rootCause.evidenceIds, "/rootCause/evidenceIds");
  diagnosis.findings.forEach((finding, index) => addRefs(finding.evidenceIds, "/findings/" + index + "/evidenceIds"));
  diagnosis.alternatives.forEach((alternative, index) => addRefs(alternative.evidenceIds, "/alternatives/" + index + "/evidenceIds"));
  diagnosis.nextActions.forEach((action, index) => addRefs(action.evidenceIds, "/nextActions/" + index + "/evidenceIds"));

  if (diagnosis.verdict === "diagnosed") {
    if (diagnosis.rootCause === null) {
      issues.push({ path: "/rootCause", keyword: "required", message: "diagnosed 必须给出 rootCause" });
    } else {
      if (diagnosis.rootCause.evidenceIds.length < 2) {
        issues.push({ path: "/rootCause/evidenceIds", keyword: "minItems", message: "根因至少需要 2 条证据" });
      }
      if (!context.allowedServices.includes(diagnosis.rootCause.service)) {
        issues.push({ path: "/rootCause/service", keyword: "scope", message: "根因服务不在允许集合内：" + diagnosis.rootCause.service });
      }
      const kinds = new Set(
        diagnosis.rootCause.evidenceIds
          .map((id) => kindOf(pool, id))
          .filter((kind): kind is EvidenceKind => kind !== null),
      );
      if (kinds.size < 2) {
        issues.push({ path: "/rootCause/evidenceIds", keyword: "complementary", message: "根因需要两类互补证据，当前只有：" + [...kinds].join(",") });
      }
      const runtimeKinds = ["metric", "log", "trace", "database"] as const;
      const hasRuntime = [...kinds].some((kind) => (runtimeKinds as readonly string[]).includes(kind));
      if (!hasRuntime) {
        issues.push({
          path: "/rootCause/evidenceIds",
          keyword: "runtime",
          message: "根因缺少数运行证据（metric/log/trace/database）：仅凭部署记录和代码无法确定根因，请改判 inconclusive",
        });
      }
    }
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
    const positive = [...referenced]
      .map((id) => byId.get(id))
      .filter((item): item is Evidence => item !== undefined)
      .filter((item) => item.temporalScope === "incident_window")
      .filter((item) => {
        if (item.kind === "metric" || item.kind === "trace") return true;
        // 日志也可以证明“当前正常”，但必须包含非 ERROR 的成功样本
        if (item.kind === "log") {
          const hits = (item.facts as { hits?: Array<{ severity?: string | null }> } | null)?.hits ?? [];
          return hits.some((hit) => hit.severity !== "ERROR");
        }
        return false;
      });
    if (positive.length === 0) {
      issues.push({ path: "/verdict", keyword: "evidence", message: "no_anomaly 必须引用本次窗口内的正向指标或链路证据；没有日志不等于正常" });
    }
  }

  return { ok: issues.length === 0, issues, diagnosis: issues.length === 0 ? diagnosis : null };
}
