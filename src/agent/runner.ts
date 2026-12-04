import type pg from "pg";
import type { AgentEvent } from "@earendil-works/pi-agent-core";
import type { Message } from "@earendil-works/pi-ai";
import type { AppConfig, BudgetsConfig, ServicesConfig, TelemetryMapping } from "../config.js";
import { loadServices } from "../config.js";
import { createPool, withTransaction } from "../storage/db.js";
import { createModelRuntime, createTroubleshooterAgent, endModelRequest, type ModelRuntime } from "./create-agent.js";
import { buildSystemPrompt, buildUserPrompt, PROMPT_VERSION } from "./prompts.js";
import { createToolRegistry, type ToolDeps } from "../tools/registry.js";
import { defaultRepository } from "../adapters/code.js";
import { createBusinessDbPool } from "../adapters/business-db.js";
import { loadAllEvidence, loadEvidence } from "../evidence/store.js";
import { finishRun } from "../storage/finish.js";
import { heartbeat, isCancelRequested, LeaseLostError } from "../queue/claim.js";
import { DIAGNOSIS_SCHEMA_VERSION, INVESTIGATION_VALIDATION_VERSION, projectHypotheses, type Diagnosis, type DiagnosisContext } from "../domain/diagnosis.js";
import type { IncidentInput } from "../domain/incident.js";
import type { ClaimedRun } from "../queue/claim.js";
import { RunBudget } from "./budget.js";
import { createDiagnosisHarness, SOURCE_TOOLS } from "./harness.js";
import { createInvestigationContextTool } from "../tools/investigation-context.js";
import { Investigation } from "../storage/investigation.js";
import { createHypothesisTool, withProbeIntent } from "../tools/hypotheses.js";
import { createReadEvidenceTool } from "../tools/read-evidence.js";
import { diagnosticMemory, projectContext } from "./context-budget.js";
import { ModelBudget, type BudgetBlock, type ContextMode, type ProjectionAudit } from "./token-budget.js";
import { auditHypotheses, DiagnosisProgress, type EvidencePolicy, type HypothesisAudit } from "./evidence-harness.js";
import type { Evidence } from "../domain/evidence.js";

export interface RunnerDeps {
  readonly pool: pg.Pool;
  readonly config: AppConfig;
  readonly services: ServicesConfig;
  readonly budgets: BudgetsConfig;
  readonly mapping: TelemetryMapping;
  readonly rootDir: string;
  readonly modelRuntime?: ModelRuntime;
  readonly onToolExecution?: (callId: string, name: string) => void;
  readonly contextMode?: ContextMode;
  readonly evidencePolicy?: EvidencePolicy;
  readonly evidenceToolProfile?: ToolDeps["evidenceToolProfile"];
}

/** 逐 run 独立 Agent，事件落库，诊断校验后同事务完成（规格 §9.2）。 */
export async function runDiagnosis(deps: RunnerDeps, run: ClaimedRun): Promise<void> {
  const input = run.inputJson as IncidentInput;
  const entry = deps.services.services.find((s) => s.id === input.service);
  if (entry === undefined) throw new Error("unknown service: " + input.service);

  const relatedAlerts = input.source === "alertmanager" ? await deps.pool.query<{ service: string; alert_name: string; status: string }>(
    "SELECT service, alert_name, status FROM incident_alerts WHERE incident_id = $1 AND starts_at <= $2 ORDER BY starts_at LIMIT 20",
    [run.incidentId, input.window.end],
  ) : null;
  const prior = run.reason === "followup" ? (await deps.pool.query<{ summary: string; verdict: string; source_kinds: unknown }>(
    `SELECT left(d.payload->>'summary', 480) AS summary, d.payload->>'verdict' AS verdict,
            (SELECT jsonb_agg(DISTINCT e.kind) FROM evidence e WHERE e.run_id=r.id) AS source_kinds
     FROM analysis_runs current
     JOIN analysis_runs r ON r.incident_id=current.incident_id AND r.sequence < current.sequence
     JOIN diagnoses d ON d.run_id=r.id WHERE current.id=$1 ORDER BY r.sequence DESC LIMIT 1`,
    [run.runId],
  )).rows[0] : undefined;
  const alertServices = (relatedAlerts?.rows ?? []).map((item) => item.service)
    .filter((name) => deps.services.services.some((service) => service.id === name));
  const allowedServices = [...new Set([entry.id, ...alertServices, ...entry.dependencies])].slice(0, 10);
  const scope = {
    runId: run.runId,
    attemptId: run.attemptId,
    environment: input.environment,
    allowedServices,
    window: input.window,
    suppliedTraceIds: input.traceIds,
    maxEvidenceBytes: deps.budgets.run.maxEvidenceBytesPerRun,
  };

  const businessPool = deps.config.sources.businessDbReadonlyUrl === null ? null : createBusinessDbPool(deps.config.sources.businessDbReadonlyUrl);
  const repo = defaultRepository(deps.rootDir);
  const labels = input.labels as Record<string, string>;
  const benchmark = input.source === "benchmark" && deps.config.benchmarkMode;
  const governance = !(benchmark && labels["benchmark_governance"] === "plain");
  const investigation = governance ? new Investigation(deps.pool, run, allowedServices) : undefined;
  const contextMode = deps.contextMode ?? (governance ? "closing" : "metered");
  const adaptive = investigation !== undefined && (contextMode === "adaptive" || contextMode === "closing");
  const protectFinal = adaptive && contextMode === "closing";
  const configuredPolicy = process.env["PIOPS_EVIDENCE_HARNESS"];
  const evidencePolicy = deps.evidencePolicy ?? (configuredPolicy === "off" || configuredPolicy === "progress" ? configuredPolicy : "review");
  const evidenceAware = investigation !== undefined && evidencePolicy !== "off";
  const observeEvidence = evidenceAware || (benchmark && investigation !== undefined);
  const progress = new DiagnosisProgress(evidenceAware && evidencePolicy === "progress");
  const observedEvidence = new Map<string, Evidence>();
  const reviewedSubmissions = new Set<string>();
  let lastAudit: HypothesisAudit[] = [];
  let stagnant = 0;
  const reviewScope: DiagnosisContext = { runId: run.runId, environment: input.environment, window: input.window, allowedServices,
    primaryService: input.service, latencyConcern: /超时|延时|延迟|变慢|响应慢|latency|timeout|slow/i.test(input.symptom), evidence: [] };
  const loadAttemptEvidence = async (ids: readonly string[]) => (await loadEvidence(deps.pool, run.runId, ids))
    .filter((item) => item.attemptId === run.attemptId);

  let submitted: Diagnosis | null = null;
  const budget = new RunBudget({
    maxToolCalls: deps.budgets.run.maxToolCalls,
    maxSubmissions: deps.budgets.run.reservedModelRequestsForResult,
    maxModelRequests: deps.budgets.run.maxModelRequests,
  });
  const tools = createToolRegistry({
    pool: deps.pool,
    businessPool,
    mapping: deps.mapping,
    repo,
    allowedCodePaths: Object.fromEntries(deps.services.services.map((service) => [service.id, service.allowedCodePaths])),
    scope,
    allowedTables: entry.allowedDatabaseTables ?? [],
    allowedTablesByService: Object.fromEntries(deps.services.services.map((service) => [service.id, service.allowedDatabaseTables ?? []])),
    evidenceToolProfile: deps.evidenceToolProfile,
    urls: {
      prometheus: deps.config.sources.prometheusUrl,
      opensearch: deps.config.sources.opensearchUrl,
      jaeger: deps.config.sources.jaegerUrl,
    },
    buildContext: async (): Promise<DiagnosisContext> => ({
      ...reviewScope,
      investigation: investigation?.snapshot(),
      evidence: (await loadAllEvidence(deps.pool, run.runId)).filter((item) => item.attemptId === run.attemptId),
    }),
    onSubmitted: (diagnosis) => {
      submitted = diagnosis;
    },
    onReview: async (callId, review) => {
      reviewedSubmissions.add(callId);
      await emitRecord("diagnosis_review", { callId, turn: budget.snapshot().modelRequests, ...review });
    },
  });
  const dataTools = investigation === undefined ? tools : tools.map((tool) => tool.name === "submit_diagnosis" ? tool : withProbeIntent(tool));
  dataTools.push(createInvestigationContextTool({
    pool: deps.pool,
    scope,
    topology: Object.fromEntries(deps.services.services.map((service) => [service.id, service.dependencies])),
    history: input.source !== "benchmark",
  }));
  if (investigation !== undefined) dataTools.push(createHypothesisTool(investigation, loadAttemptEvidence, evidenceAware));

  // 预算守卫：超限直接以工具错误返回，让模型看到明确原因
  // 仅 benchmark + BENCHMARK_MODE 生效：模拟指定数据源不可用（规格 §12.3），真实告警不受影响
  const noCode = benchmark && labels["no_code"] === "true";
  const degraded = new Set(
    benchmark
      ? (labels["benchmark_unavailable"] ?? "").split(",").map((s) => s.trim()).filter(Boolean)
      : [],
  );
  const degradeMode = labels["benchmark_degrade"] === "timeout" ? "timeout" : "unavailable";
  const hideSource = benchmark && (noCode || labels["hide_source"] === "true");
  const noCodeTools = dataTools
    .filter((tool) => !(hideSource && SOURCE_TOOLS.has(tool.name)))
    .map((tool) => {
      if (!hideSource || tool.name !== "get_deployment") return tool;
      return {
        ...tool,
        execute: async (id: string, params: unknown) => {
          const result = await tool.execute(id, params as never);
          const text = result.content.map((c) => (c.type === "text" ? c.text : "")).join("\n");
          let redacted = text;
          try {
            const parsed = JSON.parse(text) as { data?: { deployment?: Record<string, unknown> } };
            if (parsed.data?.deployment !== undefined) {
              delete parsed.data.deployment["sourceSha"];
              delete parsed.data.deployment["imageId"];
              delete parsed.data.deployment["repository"];
              redacted = JSON.stringify(parsed);
            }
          } catch {
            /* 保持原文 */
          }
          return { ...result, content: [{ type: "text" as const, text: redacted }] };
        },
      };
    });

  const guardedTools = [...noCodeTools, ...(adaptive && !hideSource ? [createReadEvidenceTool(loadAttemptEvidence)] : [])].map((tool) => {
    if (!degraded.has(tool.name)) return tool;
    return {
      ...tool,
      execute: async () => ({
        content: [
          {
            type: "text" as const,
            text:
              degradeMode === "timeout"
                ? "TIMEOUT: 该数据源查询超时（benchmark 模拟），请换用其他证据并在结论中说明日志缺失。"
                : "DATA_NOT_READY: 本案例中该数据源不可用（benchmark 模拟），请基于其他证据或给出 inconclusive。",
          },
        ],
        details: {
          status: "error",
          error: { code: degradeMode === "timeout" ? "TIMEOUT" : "DATA_NOT_READY", message: "benchmark 模拟数据源异常" },
        },
        isError: true,
      }),
    };
  });

  const modelRuntime = deps.modelRuntime ?? createModelRuntime(deps.config);
  const maxModelRequests = deps.budgets.run.maxModelRequests;
  const lastInvestigationTurn = Math.max(0, maxModelRequests - deps.budgets.run.reservedModelRequestsForResult);
  const modelLimits = deps.budgets.model;
  const contextLimit = Math.min(modelLimits.maxVisibleContextTokens, modelRuntime.model.contextWindow - modelLimits.maxOutputTokens);
  let modelBudgetReason: string | null = null;
  let budgetExhaustion: "tool" | "model_requests" | BudgetBlock | null = null;
  const canRequestModel = () => modelBudgetReason === null && budget.snapshot().modelRequests < maxModelRequests;
  const totals = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 };
  const cutoffAt = Math.min(Date.parse(run.deadlineAt), Date.now() + deps.budgets.run.deadlineSeconds * 1000) - 1_000;
  const meter = new ModelBudget(modelRuntime.model, modelLimits, cutoffAt);
  let projection: ProjectionAudit | null = null;
  let stage = "investigating";
  let submissionOnly = false;
  let reserve: { input: number; output: number; timeMs: number; requests: number } | undefined;
  let submissionSource = "model";
  const agent = createTroubleshooterAgent({
    modelRuntime: {
      ...modelRuntime,
      streamFn: (model, context, options) => {
        if (options?.signal?.aborted) return endModelRequest(model, "aborted", "run stopped");
        const used = budget.snapshot();
        const round = meter.start(used.modelRequests, submissionOnly ? "submission_only" : stage, context.messages, projection, reserve, contextMode === "legacy");
        const audit = meter.rounds.at(-1)!;
        audit.requestAndToolBudget = { requests: Math.max(0, maxModelRequests - used.modelRequests + 1),
          tools: Math.max(0, deps.budgets.run.maxToolCalls - used.toolCalls),
          submissions: Math.max(0, deps.budgets.run.reservedModelRequestsForResult - used.submissions) };
        if (round.block !== null) {
          budgetExhaustion = round.block;
          modelBudgetReason = "模型请求被资源预算拦截（" + round.block + "），未形成通过校验的诊断。";
          return endModelRequest(model, "aborted", modelBudgetReason);
        }
        const timeoutMs = Math.max(1, Math.min(cutoffAt - Date.now() - (reserve?.timeMs ?? 0), modelLimits.requestTimeoutSeconds * 1000));
        return modelRuntime.streamFn(model, context, {
          ...options, maxTokens: round.maxOutput, timeoutMs,
          signal: AbortSignal.any([options?.signal ?? new AbortController().signal,
            AbortSignal.timeout(timeoutMs)]),
          ...(submissionOnly && modelRuntime.kind === "deepseek" ? { onPayload: async (payload: unknown, selected: typeof model) => ({
            ...((await options?.onPayload?.(payload, selected) ?? payload) as object), thinking: { type: "disabled" },
            tool_choice: { type: "function", function: { name: "submit_diagnosis" } },
          }) } : {}),
        });
      },
    },
    tools: guardedTools.map((tool) => deps.onToolExecution === undefined ? tool : {
      ...tool,
      execute: (id, args, signal, update) => {
        deps.onToolExecution?.(id, tool.name);
        return tool.execute(id, args, signal, update);
      },
    }), systemPrompt: buildSystemPrompt(deps.budgets.run, investigation !== undefined),
    hooks: createDiagnosisHarness({
      budget, maxModelRequests, lastInvestigationTurn, allowedServices,
      maxContextSize: contextLimit,
      retryableAttempts: deps.budgets.tools.retryableAttempts,
      loadEvidence: loadAttemptEvidence,
      isSubmitted: () => submitted !== null,
      governance, investigation, hideRevision: hideSource,
      isClosing: () => protectFinal && stage === "closing",
      isSubmissionOnly: () => submissionOnly,
      blockExploration: (name, args) => progress.blockExploration(name, args),
      collectEvidence: !observeEvidence ? undefined : (items) => { for (const item of items) observedEvidence.set(item.id, item); },
      project: !adaptive ? undefined : (messages, evidence, summaries) => {
        const state = investigation.snapshot();
        const remaining = meter.remaining();
        const turns = Math.max(1, maxModelRequests - budget.snapshot().modelRequests + 1);
        submissionOnly = protectFinal && turns === 1;
        const scopedMessages = !submissionOnly ? messages : messages.map((message) => message.role === "system" && message.toolsAdded ?
          { ...message, toolsAdded: message.toolsAdded.filter((tool) => tool.name === "submit_diagnosis") } : message);
        const memory = diagnosticMemory(state, evidence, protectFinal ? allowedServices : undefined, evidenceAware ? lastAudit : undefined);
        const firstUser = scopedMessages.findIndex((item) => item.role === "user");
        const protectedMessages = scopedMessages.filter((message, index) => message.role === "system" || index === firstUser);
        const minimum = meter.estimate([...protectedMessages, { role: "user", content: JSON.stringify(memory.core), timestamp: 0 }] as Message[]).guarded + 160;
        const recent = meter.rounds.slice(-2);
        const finalOutput = Math.min(meter.outputLimit, Math.max(512, ...recent.map((round) => round.actual?.output ?? 0)));
        const finalTime = Math.min(modelLimits.requestTimeoutSeconds * 1000,
          Math.max(deps.budgets.tools.defaultTimeoutSeconds * 1000, ...recent.map((round) => round.durationMs ?? 0)) + 1_000);
        if (protectFinal) {
          if (stage === "closing" || turns <= deps.budgets.run.reservedModelRequestsForResult || remaining.input < minimum * 2 ||
            remaining.output < finalOutput * 2 || remaining.timeMs <= finalTime * 2 ||
            budget.snapshot().toolCalls >= deps.budgets.run.maxToolCalls) stage = "closing";
          else if (turns <= deps.budgets.run.reservedModelRequestsForResult + 1 || remaining.input < minimum * 3 ||
            remaining.output < finalOutput * 3 || remaining.timeMs <= finalTime * 3) stage = "warning";
        }
        const inputReserve = protectFinal && turns > 1 && remaining.input >= minimum * 2 ? minimum : 0;
        reserve = !protectFinal ? undefined : { input: inputReserve,
          output: turns > 1 && remaining.output > finalOutput * 2 ? finalOutput : 0,
          timeMs: turns > 1 && remaining.timeMs > finalTime * 2 ? finalTime : 0,
          requests: Math.min(turns - 1, deps.budgets.run.reservedModelRequestsForResult) };
        const hard = Math.min(meter.inputLimit(meter.outputLimit), remaining.input - inputReserve);
        const target = Math.min(hard, Math.max(minimum, Math.floor(remaining.input / turns)));
        const note = !protectFinal ? "" : " 预算余量：输入 " + remaining.input + "，输出 " + remaining.output + "，请求 " + turns +
          "，时间约 " + Math.ceil(remaining.timeMs / 1_000) + " 秒。" + (submissionOnly ?
            "最后一次模型请求，只调用 submit_diagnosis。若根因尚无通过审核的假设与支持关系，提交简短 inconclusive。" : stage === "closing" ?
            "进入收尾。现在就提交初稿，给审核失败留修正机会。可以在同一轮先 manage_hypotheses 再 submit_diagnosis。" +
            "未获直接支持的其他候选可以保留。每批假设更新最多 8 项，优先审核根因的两条关键证据。observed 必须带证据编号。" :
            stage === "warning" ? "优先解决最能区分活跃假设的待验证问题，避免重复取证。" : "") +
          (memory.core.unassignedSignals?.length && !submissionOnly ? " unassignedSignals 是尚未纳入假设的直接信号，请核对后决定是否新增或重新关联假设。" : "") +
          (evidenceAware && lastAudit.length ? " review 是与提交共用的审核：ready=true 可用 use 中已关联的证据提交；review 中是待判断的证据编号。checkPair/check 是待核对的已有证据，按事实关联支持、反证、背景、无关或暂无法判断。已有可用证据先关联，缺直接信号或独立佐证再取证。" +
            (submissionOnly ? " 没有 ready=true 时仅提交 inconclusive。" : "") : "") +
          (evidenceAware && evidencePolicy === "progress" && stagnant >= 2 && !submissionOnly ?
            " 连续轮次没有形成新审核进展。优先补已有证据的关联，或换一个能区分假设的查询。" : "");
        const planned = projectContext(scopedMessages, memory, meter, target, note, summaries, stage === "closing" ? "finalization_reserve" : "remaining_input_and_context");
        if (submissionOnly) {
          planned.audit.before += meter.estimate(messages as Message[]).guarded - meter.estimate(scopedMessages as Message[]).guarded;
          planned.audit.compacted.tool_catalog_for_final_submission = 1;
          planned.audit.trigger = "submission_only";
        }
        projection = planned.audit;
        return planned.messages;
      },
    }),
  });

  const pendingTools = new Map<string, { name: string; args: unknown; startedAt: number }>();
  let cancelled = false;
  let leaseLost = false;
  let lastModelError: string | null = null;

  const emitRecord = async (type: string, payload: unknown): Promise<void> => {
    await withTransaction(deps.pool, async (client) => {
      const lease = await client.query("SELECT 1 FROM analysis_runs WHERE id = $1 AND lease_token = $2 FOR SHARE", [run.runId, run.leaseToken]);
      if (lease.rowCount === 0) return;
      await client.query(
        `INSERT INTO run_events (run_id, seq, attempt_id, type, payload)
         SELECT $1, COALESCE(MAX(seq), 0) + 1, $2, $3, $4 FROM run_events WHERE run_id = $1`,
        [run.runId, run.attemptId, type, JSON.stringify(payload)],
      );
    });
  };
  const emitEvent = (event: AgentEvent) => emitRecord(event.type, sanitizeEvent(event));

  const unsubscribe = agent.subscribe(async (event) => {
    // 流式增量不落库（规格 §9.4 只保存公开的工具选择/输入输出/结论）
    if (event.type === "message_update") return;

    if (event.type === "turn_start") {
      await emitEvent(event);
      if (!budget.onTurnStart()) agent.abort();
      // 提醒模型使用保留轮次审核和提交，Pi 在下一次 drain 注入。
      if (!protectFinal && budget.snapshot().modelRequests === lastInvestigationTurn) {
        agent.steer({
          role: "user",
          content: [{ type: "text", text: "进入保留模型轮次，请用已有证据完成假设审核并提交。证据不足就提交 inconclusive。" }],
          timestamp: Date.now(),
        } as never);
      }
      return;
    }
    if (event.type === "tool_execution_start") {
      pendingTools.set(event.toolCallId, { name: event.toolName, args: event.args, startedAt: Date.now() });
      await emitEvent(event);
      return;
    }
    if (event.type === "tool_execution_end") {
      const pending = pendingTools.get(event.toolCallId);
      const status = (event.result?.details as { status?: string } | undefined)?.status ?? (event.isError ? "error" : "ok");
      const errorText = event.result?.content.find((block: { type: string; text?: string }) => block.type === "text");
      const errorCode = (event.result?.details as { error?: { code?: string } } | undefined)?.error?.code ??
        (event.isError && errorText?.type === "text" ? /^([A-Z_]+):/.exec(errorText.text)?.[1] ?? null : null);
      await deps.pool.query(
        `INSERT INTO tool_calls (run_id, attempt_id, provider_tool_call_id, name, args_json, status, duration_ms, result_bytes, error_code)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
         ON CONFLICT (run_id, provider_tool_call_id) DO NOTHING`,
        [
          run.runId,
          run.attemptId,
          event.toolCallId,
          event.toolName,
          JSON.stringify(pending?.args ?? {}),
          status === "partial" || status === "empty" ? status : event.isError ? "error" : "ok",
          event.durationMs ?? (pending === undefined ? null : Date.now() - pending.startedAt),
          JSON.stringify(event.result ?? null).length,
          errorCode,
        ],
      );
      pendingTools.delete(event.toolCallId);
      if (event.toolName === "submit_diagnosis" && event.isError && !reviewedSubmissions.has(event.toolCallId)) {
        await emitRecord("diagnosis_review", { callId: event.toolCallId, turn: budget.snapshot().modelRequests, passed: false,
          verdict: null, root: null, rootReady: false, issues: [{ path: "", keyword: errorCode ?? "tool_arguments" }] });
      }
      await emitEvent({ ...event, result: summarizeResult(event.result) } as AgentEvent);
      return;
    }
    if (event.type === "message_end") {
      const message = event.message as {
        role?: string;
        stopReason?: string;
        errorMessage?: string;
        usage?: { input?: number; output?: number; cacheRead?: number; cacheWrite?: number; cost?: { total?: number } };
      };
      if (message.role === "assistant" && message.stopReason === "error") {
        lastModelError = message.errorMessage ?? "unknown model error";
      }
      if (message.role === "assistant" && message.usage !== undefined) {
        totals.input += message.usage.input ?? 0;
        totals.output += message.usage.output ?? 0;
        totals.cacheRead += message.usage.cacheRead ?? 0;
        totals.cacheWrite += message.usage.cacheWrite ?? 0;
        totals.cost += message.usage.cost?.total ?? 0;
        if (event.message.role === "assistant") meter.complete(event.message.usage, event.message.stopReason);
        const round = meter.rounds.at(-1);
        if (round !== undefined) await emitRecord("model_budget", round);
      }
      await emitEvent(event);
      return;
    }
    if (event.type === "turn_end" && observeEvidence && investigation !== undefined) {
      const auditStarted = performance.now();
      const state = investigation.snapshot();
      lastAudit = auditHypotheses(state, observedEvidence, reviewScope);
      const signals = diagnosticMemory(state, observedEvidence, allowedServices).core.unassignedSignals?.map((item) => item.evidenceId);
      const delta = progress.complete(lastAudit, state, observedEvidence, event.toolResults.length > 0, signals);
      stagnant = delta.stalledRounds;
      await emitRecord("evidence_review", { turn: budget.snapshot().modelRequests, stage: submissionOnly ? "submission_only" : stage,
        injected: evidenceAware, progressEnabled: evidenceAware && evidencePolicy === "progress",
        evaluationMs: Math.round((performance.now() - auditStarted) * 100) / 100, ...delta, audits: lastAudit });
    }
    await emitEvent(event);
  });

  let heartbeatInProgress = false;
  const heartbeatTimer = setInterval(async () => {
    if (heartbeatInProgress) return;
    heartbeatInProgress = true;
    try {
      if (!await heartbeat(deps.pool, run.runId, run.leaseToken, deps.budgets.queue.leaseSeconds)) {
        leaseLost = true;
        agent.abort();
        return;
      }
      if (!cancelled && (await isCancelRequested(deps.pool, run.runId))) {
        cancelled = true;
        console.error("[runner] cancel requested, aborting agent");
        agent.abort();
      }
    } catch (error) {
      console.error("[runner] heartbeat failed", error);
    } finally {
      heartbeatInProgress = false;
    }
  }, deps.budgets.queue.heartbeatSeconds * 1000);

  let deadlineReached = false;
  const deadline = setTimeout(() => {
    deadlineReached = true;
    agent.abort();
  }, Math.max(1, cutoffAt - Date.now()));

  try {
    const alertHints = (relatedAlerts?.rows ?? []).filter((alert) => alert.service !== input.service);
    const userPrompt = buildUserPrompt(input) + (alertHints.length === 0 ? "" :
      "\n同一事件的关联告警供调查排序（需独立验证）：" + JSON.stringify(alertHints)) + (prior === undefined ? "" :
      "\n该事件上次的诊断只用于形成查询假设，请用这次时间窗重新取证：" + JSON.stringify(prior));
    await agent.prompt(userPrompt);
    if (leaseLost) throw new LeaseLostError(run.runId);

    if (cancelled) {
      await deps.pool.query(
        "UPDATE analysis_runs SET status='cancelled', finished_at=now(), lease_token=NULL WHERE id=$1 AND lease_token=$2",
        [run.runId, run.leaseToken],
      );
      await deps.pool.query("UPDATE run_attempts SET status='cancelled', finished_at=now() WHERE run_id=$1 AND lease_token=$2", [run.runId, run.leaseToken]);
      return;
    }

    // 规格 §10.4：模型调用本身失败（429/网络/5xx）允许有限重试一次；订阅保持开启以捕获错误
    if (submitted === null && lastModelError !== null && !deadlineReached && canRequestModel()) {
      console.error("[runner] model error, retrying once: " + lastModelError);
      lastModelError = null;
      await sleep(2_000);
      if (!deadlineReached && !cancelled && !leaseLost) await agent.prompt(userPrompt);
    }
    if (cancelled) {
      await deps.pool.query(
        "UPDATE analysis_runs SET status='cancelled', finished_at=now(), lease_token=NULL WHERE id=$1 AND lease_token=$2",
        [run.runId, run.leaseToken],
      );
      return;
    }
    if (leaseLost) throw new LeaseLostError(run.runId);
    if (submitted === null && lastModelError !== null && !deadlineReached && modelBudgetReason === null && !submissionOnly) {
      throw new Error("MODEL_ERROR: " + lastModelError);
    }

    // 规格 §9.2：只输出自然语言时给一次受预算限制的修正机会
    if (submitted === null && !deadlineReached && canRequestModel()) {
      if (protectFinal) stage = "closing";
      await agent.prompt(
        "请完成必要的假设审核并调用 submit_diagnosis。证据不足请提交 inconclusive，并在 missingEvidence 里说明证据缺口。",
      );
    }

    if (submitted === null) {
      if (lastModelError !== null && !deadlineReached && modelBudgetReason === null && !submissionOnly) throw new Error("MODEL_ERROR: " + lastModelError);
      const toolsExhausted = budget.snapshot().toolCalls >= deps.budgets.run.maxToolCalls;
      if (!deadlineReached && canRequestModel() && !toolsExhausted && !protectFinal) throw new Error("OUTPUT_INVALID: 模型未提交结构化诊断（prompt " + PROMPT_VERSION + "）");
      if (deadlineReached || toolsExhausted || !canRequestModel()) budgetExhaustion ??= deadlineReached ? "deadline" : toolsExhausted ? "tool" : "model_requests";
      submissionSource = "fallback";
      const state = investigation?.snapshot();
      const collected = protectFinal ? (await loadAllEvidence(deps.pool, run.runId)).filter((item) => item.attemptId === run.attemptId) : [];
      const findings = collected.slice(-6).map((item) => ({ statement: item.summary.slice(0, 900) || item.kind, assessment: "observed" as const, evidenceIds: [item.id] }));
      const pending = state?.hypotheses.filter((item) => item.exclusion === undefined).map((item) =>
        (item.id + " " + item.claim + "。须核对最近证据与尚未解决的反证。").slice(0, 290)) ?? [];
      submitted = {
        schemaVersion: "1", verdict: "inconclusive", affectedServices: [input.service], rootCause: null,
        summary: modelBudgetReason ?? (deadlineReached ? "达到排查时间上限，未形成通过校验的诊断。" :
          toolsExhausted ? "达到取证预算，未形成通过校验的诊断。" : "排查结束，未形成通过校验的诊断。"),
        ...(state === undefined ? {} : { hypotheses: projectHypotheses(state) }),
        findings, alternatives: [], missingEvidence: ["在剩余预算内未能验证故障根因，请查看已采集的证据。", ...(protectFinal ? pending : [])], nextActions: [],
      };
    }
  } finally {
    clearInterval(heartbeatTimer);
    clearTimeout(deadline);
    unsubscribe();
    if (businessPool !== null) await businessPool.end();
  }

  if (leaseLost) throw new LeaseLostError(run.runId);
  const evidence = (await loadAllEvidence(deps.pool, run.runId)).filter((item) => item.attemptId === run.attemptId);
  await finishRun(deps.pool, {
    runId: run.runId,
    leaseToken: run.leaseToken,
    diagnosis: submitted,
    usage: {
      destinationId: input.source === "benchmark" ? null :
        ((input.labels as Record<string, string> | undefined)?.["chat_id"] ?? entry.notificationChatId ?? deps.config.feishu.alertChatId ?? "default"),
      promptVersion: PROMPT_VERSION,
      evidence: evidence.length,
      tokens: { ...totals },
      budget: budget.snapshot(),
      budgetExhaustion,
      contextMode, evidencePolicy, submissionSource, modelBudget: meter.rounds,
      terminationReason: submissionSource === "model" ? "accepted" : submissionOnly && lastModelError !== null ? "final_model_error" :
        budgetExhaustion ?? "no_accepted_submission",
    },
    validationVersion: investigation === undefined ? DIAGNOSIS_SCHEMA_VERSION : INVESTIGATION_VALIDATION_VERSION,
  });
}

/** 只保留公开字段，过滤 thinking/认证头（规格 §9.4）。 */
/** 工具结果片段（截断、去掉原始日志/大对象）用于复盘与评测，不进入模型上下文。 */
function sleep(ms: number): Promise<void> {
  return new Promise((resolveSleep) => setTimeout(resolveSleep, ms));
}

function summarizeResult(result: unknown): unknown {
  const details = (result as { details?: unknown }).details;
  const content = (result as { content?: Array<{ type?: string; text?: string }> }).content;
  const text = Array.isArray(content) ? content.map((c) => c.text ?? "").join("\n").slice(0, 1500) : "";
  return { status: (details as { status?: string } | undefined)?.status ?? null, text };
}

function sanitizeEvent(event: AgentEvent): Record<string, unknown> {
  const base: Record<string, unknown> = { type: event.type };
  if ("message" in event && event.message !== undefined) {
    const message = event.message as { role?: string; content?: unknown };
    base["role"] = message.role ?? null;
    const meta = message as { stopReason?: string; errorMessage?: string };
    if (meta.stopReason !== undefined) base["stopReason"] = meta.stopReason;
    if (meta.errorMessage !== undefined) base["errorMessage"] = meta.errorMessage.slice(0, 300);
    base["contentTypes"] = Array.isArray(message.content)
      ? message.content.map((c) => (typeof c === "object" && c !== null ? (c as { type?: string }).type ?? "unknown" : typeof c))
      : [];
  }
  if (event.type === "tool_execution_start" || event.type === "tool_execution_end") {
    const e = event as unknown as { toolName?: string; toolCallId?: string };
    base["toolName"] = e.toolName ?? null;
    base["toolCallId"] = e.toolCallId ?? null;
  }
  if (event.type === "tool_execution_end") {
    const e = event as unknown as { isError?: boolean; durationMs?: number; result?: unknown };
    base["isError"] = e.isError ?? false;
    base["durationMs"] = e.durationMs ?? null;
    base["result"] = e.result ?? null;
  }
  if (event.type === "agent_end") base["willRetry"] = (event as unknown as { willRetry?: boolean }).willRetry ?? false;
  return base;
}

export async function createRunnerPool(config: AppConfig): Promise<pg.Pool> {
  return createPool({ connectionString: config.databaseUrl });
}

export { loadServices };
