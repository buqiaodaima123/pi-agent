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
import { heartbeat } from "../queue/claim.js";
import type { Diagnosis, DiagnosisContext } from "../domain/diagnosis.js";
import type { IncidentInput } from "../domain/incident.js";
import type { ClaimedRun } from "../queue/claim.js";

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

  const modelRuntime = createModelRuntime(deps.config);
  const agent = createTroubleshooterAgent({ modelRuntime, tools, systemPrompt: buildSystemPrompt() });

  const emitEvent = async (event: AgentEvent): Promise<void> => {
    const payload = sanitizeEvent(event);
    await deps.pool.query(
      `INSERT INTO run_events (run_id, seq, attempt_id, type, payload)
       SELECT $1, COALESCE(MAX(seq), 0) + 1, $2, $3, $4 FROM run_events WHERE run_id = $1`,
      [run.runId, run.attemptId, event.type, JSON.stringify(payload)],
    );
  };

  const unsubscribe = agent.subscribe(async (event) => {
    await emitEvent(event);
  });

  const heartbeatTimer = setInterval(() => {
    void heartbeat(deps.pool, run.runId, run.leaseToken, deps.budgets.queue.leaseSeconds);
  }, deps.budgets.queue.heartbeatSeconds * 1000);

  const deadline = setTimeout(() => {
    agent.abort();
  }, deps.budgets.run.deadlineSeconds * 1000);

  try {
    await agent.prompt(buildUserPrompt(input));
  } finally {
    clearInterval(heartbeatTimer);
    clearTimeout(deadline);
    unsubscribe();
    if (businessPool !== null) await businessPool.end();
  }

  if (submitted === null) {
    throw new Error("OUTPUT_INVALID: 模型未提交结构化诊断（prompt " + PROMPT_VERSION + "）");
  }

  const evidence = await loadAllEvidence(deps.pool, run.runId);
  await finishRun(deps.pool, {
    runId: run.runId,
    leaseToken: run.leaseToken,
    diagnosis: submitted,
    usage: { destinationId: entry.notificationChatId ?? "default", promptVersion: PROMPT_VERSION, evidence: evidence.length },
    validationVersion: "diagnosis-v1",
  });
}

/** 只保留公开字段，过滤 thinking/认证头（规格 §9.4）。 */
function sanitizeEvent(event: AgentEvent): Record<string, unknown> {
  const base: Record<string, unknown> = { type: event.type };
  if ("message" in event && event.message !== undefined) {
    const message = event.message as { role?: string; content?: unknown };
    base["role"] = message.role ?? null;
    base["contentTypes"] = Array.isArray(message.content)
      ? message.content.map((c) => (typeof c === "object" && c !== null ? (c as { type?: string }).type ?? "unknown" : typeof c))
      : [];
  }
  if (event.type === "tool_execution_start" || event.type === "tool_execution_end") {
    const e = event as unknown as { toolName?: string; toolCallId?: string };
    base["toolName"] = e.toolName ?? null;
    base["toolCallId"] = e.toolCallId ?? null;
  }
  if (event.type === "agent_end") base["willRetry"] = (event as unknown as { willRetry?: boolean }).willRetry ?? false;
  return base;
}

export async function createRunnerPool(config: AppConfig): Promise<pg.Pool> {
  return createPool({ connectionString: config.databaseUrl });
}

export { loadServices };
