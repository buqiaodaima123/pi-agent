import type pg from "pg";
import type { AgentEvent } from "@earendil-works/pi-agent-core";
import type { AppConfig, BudgetsConfig, ServicesConfig, TelemetryMapping } from "../config.js";
import { loadServices } from "../config.js";
import { createPool } from "../storage/db.js";
import { createModelRuntime, createTroubleshooterAgent } from "./create-agent.js";
import { buildSystemPrompt, buildUserPrompt, PROMPT_VERSION } from "./prompts.js";
import { createToolRegistry } from "../tools/registry.js";
import { defaultRepository } from "../adapters/code.js";
import { createBusinessDbPool } from "../adapters/business-db.js";
import { loadAllEvidence } from "../evidence/store.js";
import { finishRun } from "../storage/finish.js";
import { heartbeat, isCancelRequested } from "../queue/claim.js";
import type { Diagnosis, DiagnosisContext } from "../domain/diagnosis.js";
import type { IncidentInput } from "../domain/incident.js";
import type { ClaimedRun } from "../queue/claim.js";
import { RunBudget, BudgetExceededError } from "./budget.js";

export interface RunnerDeps {
  readonly pool: pg.Pool;
  readonly config: AppConfig;
  readonly services: ServicesConfig;
  readonly budgets: BudgetsConfig;
  readonly mapping: TelemetryMapping;
  readonly rootDir: string;
}

/** 逐 run 独立 Agent，事件落库，诊断校验后同事务完成（规格 §9.2）。 */
export async function runDiagnosis(deps: RunnerDeps, run: ClaimedRun): Promise<void> {
  const input = run.inputJson as IncidentInput;
  const entry = deps.services.services.find((s) => s.id === input.service);
  if (entry === undefined) throw new Error("unknown service: " + input.service);

  const allowedServices = [entry.id, ...entry.dependencies].slice(0, 10);
  const scope = {
    runId: run.runId,
    attemptId: run.attemptId,
    environment: input.environment,
    allowedServices,
    window: input.window,
  };

  const businessPool = deps.config.sources.businessDbReadonlyUrl === null ? null : createBusinessDbPool(deps.config.sources.businessDbReadonlyUrl);
  const repo = { ...defaultRepository(deps.rootDir), allowedPaths: entry.allowedCodePaths };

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
    scope,
    allowedTables: entry.allowedDatabaseTables ?? [],
    urls: {
      prometheus: deps.config.sources.prometheusUrl,
      opensearch: deps.config.sources.opensearchUrl,
      jaeger: deps.config.sources.jaegerUrl,
    },
    buildContext: async (): Promise<DiagnosisContext> => ({
      runId: run.runId,
      environment: input.environment,
      window: input.window,
      allowedServices,
      evidence: await loadAllEvidence(deps.pool, run.runId),
    }),
    onSubmitted: (diagnosis) => {
      submitted = diagnosis;
    },
  });

  // 预算守卫：超限直接以工具错误返回，让模型看到明确原因
  const budgetedTools = tools.map((tool) => ({
    ...tool,
    execute: async (toolCallId: string, params: unknown, signal?: AbortSignal, onUpdate?: unknown) => {
      try {
        budget.consumeTool(tool.name);
      } catch (error) {
        const message = (error as Error).message;
        return {
          content: [{ type: "text" as const, text: message }],
          details: { status: "error", error: { code: "BUDGET_EXCEEDED", message } },
          isError: true,
        };
      }
      return tool.execute(toolCallId, params, signal, onUpdate as never);
    },
  }));

  // 仅 benchmark + BENCHMARK_MODE 生效：模拟指定数据源不可用（规格 §12.3），真实告警不受影响
  const labels = input.labels as Record<string, string>;
  // 第三种方法 agent_no_code：关闭代码类工具，并隐藏部署的源码映射
  const labelsAll = input.labels as Record<string, string>;
  const noCode = labelsAll["no_code"] === "true";
  const degraded = new Set(
    input.source === "benchmark" && deps.config.benchmarkMode
      ? (labels["benchmark_unavailable"] ?? "").split(",").map((s) => s.trim()).filter(Boolean)
      : [],
  );
  const degradeMode = labelsAll["benchmark_degrade"] === "timeout" ? "timeout" : "unavailable";
  const hideSource = labelsAll["hide_source"] === "true";
  const codeTools = new Set(["search_code", "read_code", "diff_code"]);
  const redactedTools = budgetedTools.map((tool) => {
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
            delete parsed.data.deployment["repository"];
            delete parsed.data.deployment["imageId"];
            redacted = JSON.stringify(parsed);
          }
        } catch {
          /* 保持原文 */
        }
        return { ...result, content: [{ type: "text" as const, text: redacted }] };
      },
    };
  });
  const noCodeTools = redactedTools
    .filter((tool) => !(noCode && codeTools.has(tool.name)))
    .map((tool) => {
      if (!noCode || tool.name !== "get_deployment") return tool;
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

  const guardedTools = noCodeTools.map((tool) => {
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

  const modelRuntime = createModelRuntime(deps.config);
  const agent = createTroubleshooterAgent({ modelRuntime, tools: guardedTools, systemPrompt: buildSystemPrompt() });

  const pendingTools = new Map<string, { name: string; args: unknown; startedAt: number }>();
  let cancelled = false;
  let lastModelError: string | null = null;
  const totals = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 };

  const emitEvent = async (event: AgentEvent): Promise<void> => {
    const payload = sanitizeEvent(event);
    await deps.pool.query(
      `INSERT INTO run_events (run_id, seq, attempt_id, type, payload)
       SELECT $1, COALESCE(MAX(seq), 0) + 1, $2, $3, $4 FROM run_events WHERE run_id = $1`,
      [run.runId, run.attemptId, event.type, JSON.stringify(payload)],
    );
  };

  const unsubscribe = agent.subscribe(async (event) => {
    // 流式增量不落库（规格 §9.4 只保存公开的工具选择/输入输出/结论）
    if (event.type === "message_update") return;

    if (event.type === "turn_start") {
      await emitEvent(event);
      if (!budget.onTurnStart()) agent.abort();
      // 预算只剩 1 次模型请求时，强制模型收尾提交（steer 在下一个 drain 点注入）
      if (budget.snapshot().modelRequests === deps.budgets.run.maxModelRequests - 2) {
        agent.steer({
          role: "user",
          content: [{ type: "text", text: "预算只剩 2 次模型请求：请立刻调用 submit_diagnosis 收尾，不要再调用其他工具；证据不足就用 inconclusive。" }],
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
      const errorCode = (event.result?.details as { error?: { code?: string } } | undefined)?.error?.code ?? null;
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
      }
      await emitEvent(event);
      return;
    }
    await emitEvent(event);
  });

  const heartbeatTimer = setInterval(() => {
    void (async () => {
      await heartbeat(deps.pool, run.runId, run.leaseToken, deps.budgets.queue.leaseSeconds);
      if (!cancelled && (await isCancelRequested(deps.pool, run.runId))) {
        cancelled = true;
        console.error("[runner] cancel requested, aborting agent");
        agent.abort();
      }
    })();
  }, deps.budgets.queue.heartbeatSeconds * 1000);

  const deadline = setTimeout(() => {
    agent.abort();
  }, deps.budgets.run.deadlineSeconds * 1000);

  try {
    await agent.prompt(buildUserPrompt(input));

    if (cancelled) {
      await deps.pool.query(
        "UPDATE analysis_runs SET status='cancelled', finished_at=now(), lease_token=NULL WHERE id=$1 AND lease_token=$2",
        [run.runId, run.leaseToken],
      );
      await deps.pool.query("UPDATE run_attempts SET status='cancelled', finished_at=now() WHERE run_id=$1 AND lease_token=$2", [run.runId, run.leaseToken]);
      return;
    }

    // 规格 §10.4：模型调用本身失败（429/网络/5xx）允许有限重试一次；订阅保持开启以捕获错误
    if (submitted === null && lastModelError !== null && !budget.exceeded) {
      console.error("[runner] model error, retrying once: " + lastModelError);
      lastModelError = null;
      await sleep(2_000);
      await agent.prompt(buildUserPrompt(input));
    }
    if (cancelled) {
      await deps.pool.query(
        "UPDATE analysis_runs SET status='cancelled', finished_at=now(), lease_token=NULL WHERE id=$1 AND lease_token=$2",
        [run.runId, run.leaseToken],
      );
      return;
    }
    if (submitted === null && lastModelError !== null) {
      throw new Error("MODEL_ERROR: " + lastModelError);
    }

    // 规格 §9.2：只输出自然语言时给一次受预算限制的修正机会
    if (submitted === null && !budget.exceeded) {
      await agent.prompt(
        "你还没有调用 submit_diagnosis。现在立即提交结构化诊断；如果证据不足以定位，就用 verdict=inconclusive，并在 missingEvidence 里写明缺哪些数据。不要再调用其他工具。",
      );
    }

    if (submitted === null) {
      if (lastModelError !== null) throw new Error("MODEL_ERROR: " + lastModelError);
      if (budget.exceeded) throw new Error("BUDGET_EXCEEDED: 模型请求超过上限 " + deps.budgets.run.maxModelRequests + " 次，且未提交有效诊断");
      throw new Error("OUTPUT_INVALID: 模型未提交结构化诊断（prompt " + PROMPT_VERSION + "）");
    }
  } finally {
    clearInterval(heartbeatTimer);
    clearTimeout(deadline);
    unsubscribe();
    if (businessPool !== null) await businessPool.end();
  }

  const evidence = await loadAllEvidence(deps.pool, run.runId);
  await finishRun(deps.pool, {
    runId: run.runId,
    leaseToken: run.leaseToken,
    diagnosis: submitted,
    usage: {
      destinationId: ((input.labels as Record<string, string> | undefined)?.["chat_id"] ?? entry.notificationChatId ?? deps.config.feishu.alertChatId ?? "default"),
      promptVersion: PROMPT_VERSION,
      evidence: evidence.length,
      tokens: { ...totals },
      budget: budget.snapshot(),
    },
    validationVersion: "diagnosis-v1",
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
