import type { ModelRuntime } from "../src/agent/create-agent.js";
import type { Diagnosis } from "../src/domain/diagnosis.js";
import type { Evidence } from "../src/domain/evidence.js";
import { mechanismEvidence } from "../src/domain/investigation.js";
import { queryKey } from "../src/agent/harness.js";
import type { CaseSpec } from "../lab/cases.js";
import { providerFailure } from "./provider.js";

export function observeRun(runtime: ModelRuntime) {
  const executed = new Set<string>();
  const providerFailures: string[] = [];
  const calls: Promise<{ ms: number; usage: { input: number; output: number; cacheRead: number; cacheWrite: number; totalTokens: number; cost: { total: number } } | null; ok: boolean }>[] = [];
  let requests = 0;
  const modelRuntime: ModelRuntime = {
    ...runtime,
    streamFn: async (...args) => {
      requests += 1;
      const started = performance.now();
      try {
        const stream = await runtime.streamFn(...args);
        calls.push(stream.result().then((result) => {
          const cause = result.stopReason === "error" ? providerFailure(result.errorMessage) : null;
          if (cause) providerFailures.push(cause);
          return { ms: Math.round(performance.now() - started), usage: result.usage?.totalTokens > 0 ? result.usage : null,
            ok: result.stopReason !== "error" && result.stopReason !== "aborted" };
        }).catch(() => ({ ms: Math.round(performance.now() - started), usage: null, ok: false })));
        return stream;
      } catch (error) {
        const cause = providerFailure(error);
        if (cause) providerFailures.push(cause);
        throw error;
      }
    },
  };
  return {
    executed, modelRuntime,
    onToolExecution: (id: string) => { executed.add(id); },
    async modelMetrics() {
      const observed = await Promise.all(calls);
      const tokens = observed.flatMap((call) => call.usage === null ? [] : [call.usage]);
      return {
        requests, failedRequests: requests - observed.filter((call) => call.ok).length, providerFailures,
        observedUsageRequests: tokens.length, providerWaitMs: observed.reduce((total, call) => total + call.ms, 0),
        tokens: tokens.length === 0 ? null : tokens.reduce((total, call) => ({
          input: total.input + call.input, output: total.output + call.output, cacheRead: total.cacheRead + call.cacheRead,
          cacheWrite: total.cacheWrite + call.cacheWrite, total: total.total + call.totalTokens, costUsd: total.costUsd + call.cost.total,
        }), { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0, costUsd: 0 }),
      };
    },
  };
}

export interface ToolCallRow {
  provider_tool_call_id: string;
  name: string;
  args_json: unknown;
  status: string;
  error_code: string | null;
  duration_ms: number | null;
}

const workflowTool = new Set(["manage_hypotheses", "submit_diagnosis", "get_investigation_context", "read_evidence"]);

export function measureTools(rows: readonly ToolCallRow[], executed: ReadonlySet<string>) {
  const reads = rows.filter((row) => !workflowTool.has(row.name));
  const attempted = reads.filter((row) => executed.has(row.provider_tool_call_id));
  const keys = new Set<string>();
  let duplicate = 0;
  let ineffective = 0;
  for (const row of attempted) {
    const key = queryKey(row.name, row.args_json);
    const repeat = keys.has(key);
    if (repeat) duplicate += 1;
    if (repeat || row.status === "empty" || row.status === "error") ineffective += 1;
    // A query following backend failure alone is a potential recovery, not a repeat of an observation.
    if (row.status !== "error") keys.add(key);
  }
  return {
    totalToolCalls: rows.length, diagnosticRequested: reads.length, diagnosticExecuted: attempted.length,
    workflowCalls: rows.length - reads.length,
    emptyReads: attempted.filter((row) => row.status === "empty").length,
    failedReads: attempted.filter((row) => row.status === "error").length,
    unexecutedErrors: reads.filter((row) => row.status === "error" && !executed.has(row.provider_tool_call_id)).length,
    duplicateExecuted: duplicate, duplicateBlocked: reads.filter((row) => row.error_code === "DUPLICATE_QUERY").length,
    ineffectiveReads: ineffective,
    toolWaitMs: attempted.reduce((total, row) => total + (row.duration_ms ?? 0), 0),
  };
}

export function measureEvidence(spec: CaseSpec, diagnosis: Diagnosis | undefined, evidence: readonly Evidence[], window: { start: string; end: string },
  services: readonly string[]) {
  const refs = new Set([
    ...(diagnosis?.rootCause?.evidenceIds ?? []),
    ...(diagnosis?.findings.flatMap((item) => item.evidenceIds) ?? []),
    ...(diagnosis?.alternatives.flatMap((item) => item.evidenceIds) ?? []),
    ...(diagnosis?.nextActions.flatMap((item) => item.evidenceIds) ?? []),
    ...(diagnosis?.hypotheses?.flatMap((item) => [...item.supportEvidenceIds, ...item.refuteEvidenceIds]) ?? []),
  ]);
  const validRefs = evidence.filter((item) => refs.has(item.id) && item.environment === "lab" && services.includes(item.service) &&
    (item.temporalScope === "current_only" || item.kind === "code" && item.source.backend === "git" && !!item.source.revision ||
      item.window !== undefined && new Date(item.window.start).getTime() >= Date.parse(window.start) &&
      new Date(item.window.end).getTime() <= Date.parse(window.end)));
  const gold = spec.goldRootService && spec.goldMechanism ? { service: spec.goldRootService, mechanism: spec.goldMechanism } : null;
  const root = validRefs.filter((item) => diagnosis?.rootCause?.evidenceIds.includes(item.id));
  const relevant = gold === null ? [] : validRefs.filter((item) => mechanismEvidence(gold, item) !== "context");
  const directRoot = gold === null ? [] : root.filter((item) => mechanismEvidence(gold, item) === "direct");
  return {
    citations: refs.size, validCitations: validRefs.length, currentOnlyCitations: validRefs.filter((item) => item.temporalScope === "current_only").length,
    relevantCitations: relevant.length, directRootEvidence: directRoot.length,
    independentRootCorroboration: gold !== null && directRoot.some((direct) => root.some((item) =>
      item.kind !== direct.kind && item.source.backend !== direct.source.backend && mechanismEvidence(gold, item) !== "context")),
    relevantEvidenceIds: relevant.map((item) => item.id),
  };
}
