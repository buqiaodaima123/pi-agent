import type pg from "pg";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import type { AppConfig, BudgetsConfig, ServicesConfig, TelemetryMapping } from "../../src/config.js";
import { createModelRuntime } from "../../src/agent/create-agent.js";
import { buildSystemPrompt } from "../../src/agent/prompts.js";
import { createToolRegistry } from "../../src/tools/registry.js";
import { defaultRepository } from "../../src/adapters/code.js";
import { createBusinessDbPool } from "../../src/adapters/business-db.js";
import { loadAllEvidence } from "../../src/evidence/store.js";
import { finishRun } from "../../src/storage/finish.js";
import { validateDiagnosis, type Diagnosis, type DiagnosisContext } from "../../src/domain/diagnosis.js";
import type { IncidentInput } from "../../src/domain/incident.js";
import type { ClaimedRun } from "../../src/queue/claim.js";

/**
 * SOP 基线（规格 §14.1）：固定顺序收集证据，再用同一个模型生成同样的 Diagnosis 结构。
 * 与 agent 的差别只在“谁决定下一步查什么”：SOP 由代码定死，agent 由模型决定。
 */
export interface SopDeps {
  readonly pool: pg.Pool;
  readonly config: AppConfig;
  readonly services: ServicesConfig;
  readonly budgets: BudgetsConfig;
  readonly mapping: TelemetryMapping;
  readonly rootDir: string;
}

type Step = { tool: string; args: Record<string, unknown> };

export async function runSop(deps: SopDeps, run: ClaimedRun): Promise<void> {
  const input = run.inputJson as IncidentInput;
  const entry = deps.services.services.find((s) => s.id === input.service);
  if (entry === undefined) throw new Error("unknown service: " + input.service);

  const allowedServices = [entry.id, ...entry.dependencies].slice(0, 10);
  const scope = { runId: run.runId, attemptId: run.attemptId, environment: input.environment, allowedServices, window: input.window };
  const businessPool = deps.config.sources.businessDbReadonlyUrl === null ? null : createBusinessDbPool(deps.config.sources.businessDbReadonlyUrl);
  const tools = createToolRegistry({
    pool: deps.pool,
    businessPool,
    mapping: deps.mapping,
    repo: { ...defaultRepository(deps.rootDir), allowedPaths: entry.allowedCodePaths },
    scope,
    allowedTables: entry.allowedDatabaseTables ?? [],
    urls: { prometheus: deps.config.sources.prometheusUrl, opensearch: deps.config.sources.opensearchUrl, jaeger: deps.config.sources.jaegerUrl },
    buildContext: async (): Promise<DiagnosisContext> => ({ runId: run.runId, environment: input.environment, window: input.window, allowedServices, evidence: await loadAllEvidence(deps.pool, run.runId) }),
    onSubmitted: () => undefined,
  });

  const byName = new Map(tools.map((t) => [t.name, t]));
  const digest: string[] = [];
  let calls = 0;
  let evidenceCount = 0;

  async function invoke(tool: string, args: Record<string, unknown>): Promise<string> {
    const t = byName.get(tool);
    if (t === undefined) return "";
    calls += 1;
    try {
      const result = await t.execute("sop-" + calls, args as never);
      const text = result.content.map((c) => (c.type === "text" ? c.text : "")).join("\n");
      const details = result.details as { evidenceIds?: string[] } | null;
      evidenceCount += details?.evidenceIds?.length ?? 0;
      digest.push("## " + tool + "\n" + text.slice(0, 1500));
      return text;
    } catch (error) {
      digest.push("## " + tool + " (error)\n" + (error as Error).message);
      return "";
    }
  }

  // 固定 SOP：指标 → 错误链路 → 单条链路 → 日志 → 部署 → 代码 → 数据库
  const window = { start: input.window.start, end: input.window.end };

  async function collectOnce(): Promise<void> {
    await invoke("query_metrics", { service: entry.id, metric: "http_error_rate", ...window });
    await invoke("query_metrics", { service: entry.id, metric: "http_latency_p95", ...window });
    const tracesText = await invoke("find_traces", { service: entry.id, ...window, limit: 5 });
    let traceId: string | undefined;
    try {
      const parsed = JSON.parse(tracesText) as { data?: { traces?: Array<{ traceId: string; error: boolean }> } };
      const list = parsed.data?.traces ?? [];
      traceId = (list.find((t) => t.error) ?? list[0])?.traceId;
    } catch {
      /* 忽略解析失败 */
    }
    const spanServices = new Set<string>();
    if (traceId !== undefined) {
      const traceText = await invoke("get_trace", { traceId });
      try {
        const parsed = JSON.parse(traceText) as { data?: { spans?: Array<{ service: string; error: boolean }> } };
        for (const span of parsed.data?.spans ?? []) {
          if (span.error && span.service !== entry.id) spanServices.add(span.service);
        }
      } catch {
        /* 忽略 */
      }
    }
    await invoke("search_logs", { service: entry.id, ...window, severity: "ERROR", limit: 20 });
    for (const svc of [...spanServices].slice(0, 2)) {
      await invoke("search_logs", { service: svc, ...window, severity: "ERROR", limit: 10 });
    }
    const depText = await invoke("get_deployment", { service: entry.id, at: window.end });
    let sha: string | undefined;
    try {
      const parsed = JSON.parse(depText) as { data?: { deployment?: { sourceSha: string } } };
      sha = parsed.data?.deployment?.sourceSha;
    } catch {
      /* 忽略 */
    }
    if (sha !== undefined) {
      await invoke("search_code", { service: entry.id, revision: sha, query: "display_name" });
      await invoke("read_code", { service: entry.id, revision: sha, path: entry.allowedCodePaths[0] + "/main.go", startLine: 270, endLine: 300 });
    }
    if (entry.allowedDatabaseTables !== undefined && entry.allowedDatabaseTables.length > 0) {
      await invoke("inspect_database", { service: entry.id, view: "schema" });
      await invoke("inspect_database", { service: entry.id, view: "locks" });
    }
  }

  // 遥测有入库延迟：证据不足时等 20s 再采一次（最多 3 轮）
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    evidenceCount = 0;
    digest.length = 0;
    await collectOnce();
    if (evidenceCount >= 3) break;
    if (attempt < 3) {
      console.log("[sop] 证据不足（" + evidenceCount + " 条），20s 后重采");
      await new Promise((r) => setTimeout(r, 20_000));
    }
  }

  const runtime = createModelRuntime(deps.config);
  const contract = [
    "只输出 JSON，不要解释、不要 markdown 代码块。字段：",
    "schemaVersion:'1', verdict: diagnosed|inconclusive|no_anomaly, summary, affectedServices[], rootCause(null 或 {service,mechanism,explanation,evidenceIds}), findings[{statement,assessment,evidenceIds}], alternatives[{explanation,disposition,evidenceIds}], missingEvidence[], nextActions[{action,rationale,evidenceIds,requiresHuman:true}]。",
    "mechanism: dependency_unavailable|dependency_latency|database_lock|schema_code_mismatch|other。",
    "evidenceIds 必须来自下面证据里的 evidenceIds；diagnosed 需要 ≥2 条、覆盖两类 kind、且至少 1 条运行时证据。",
    "证据不足时用 inconclusive 并在 missingEvidence 说明。",
  ].join("\n");
  const prompt = [
    "告警：" + input.service + " / " + input.symptom + " / 窗口 " + input.window.start + " ~ " + input.window.end,
    "以下是用固定 SOP 顺序收集到的证据（工具输出片段）：",
    ...digest,
    "输出契约：",
    contract,
  ].join("\n\n");

  let modelCalls = 0;
  const totals = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 };
  let first = await callModel(runtime, prompt);
  modelCalls += 1;
  totals.input += first.usage.input; totals.output += first.usage.output; totals.cacheRead += first.usage.cacheRead; totals.cacheWrite += first.usage.cacheWrite; totals.cost += first.usage.cost;
  let text = first.text;
  let parsed = parseDiagnosis(text);
  let validation = parsed === null ? null : validateDiagnosis(parsed, await sopContext(deps, run.runId, input, allowedServices));
  if (parsed === null || validation === null || !validation.ok) {
    const issues = validation?.issues.map((i) => i.path + " " + i.message).join("; ") ?? "输出不是合法 JSON";
    const second = await callModel(runtime, prompt + "\n\n上一次输出未通过校验：" + issues + "\n请修正后重新输出 JSON。");
    modelCalls += 1;
    totals.input += second.usage.input; totals.output += second.usage.output; totals.cacheRead += second.usage.cacheRead; totals.cacheWrite += second.usage.cacheWrite; totals.cost += second.usage.cost;
    text = second.text;
    parsed = parseDiagnosis(text);
    validation = parsed === null ? null : validateDiagnosis(parsed, await sopContext(deps, run.runId, input, allowedServices));
  }
  if (parsed === null || validation === null || !validation.ok || validation.diagnosis === null) {
    throw new Error("OUTPUT_INVALID: SOP 输出未通过校验");
  }

  await finishRun(deps.pool, {
    runId: run.runId,
    leaseToken: run.leaseToken,
    diagnosis: validation.diagnosis,
    usage: { method: "sop_llm", toolCalls: calls, modelCalls, tokens: totals, promptVersion: "sop-v1" },
    validationVersion: "diagnosis-v1",
  });
  if (businessPool !== null) await businessPool.end();
}

async function sopContext(deps: SopDeps, runId: string, input: IncidentInput, allowedServices: readonly string[]): Promise<DiagnosisContext> {
  return { runId, environment: input.environment, window: input.window, allowedServices, evidence: await loadAllEvidence(deps.pool, runId) };
}

function parseDiagnosis(text: string): unknown | null {
  const cleaned = text.replace(/^\s*```(?:json)?/i, "").replace(/```\s*$/, "").trim();
  const start = cleaned.indexOf("{");
  const end = cleaned.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  try {
    return JSON.parse(cleaned.slice(start, end + 1));
  } catch {
    return null;
  }
}

interface ModelCallResult {
  readonly text: string;
  readonly usage: { input: number; output: number; cacheRead: number; cacheWrite: number; cost: number };
}

async function callModel(runtime: ReturnType<typeof createModelRuntime>, prompt: string): Promise<ModelCallResult> {
  let lastFailure: string | null = null;
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    try {
      return await callModelOnce(runtime, prompt);
    } catch (error) {
      lastFailure = (error as Error).message;
      console.log("[sop] 模型调用失败（第 " + attempt + " 次）：" + lastFailure);
      if (attempt < 3) await new Promise((r) => setTimeout(r, 2_000 * attempt));
    }
  }
  throw new Error("MODEL_ERROR: " + (lastFailure ?? "unknown"));
}

async function callModelOnce(runtime: ReturnType<typeof createModelRuntime>, prompt: string): Promise<ModelCallResult> {
  const stream = runtime.streamFn(runtime.model, { systemPrompt: buildSystemPrompt(), messages: [{ role: "user", content: [{ type: "text", text: prompt }] }] } as never, {} as never);
  let text = "";
  let lastError: string | null = null;
  let usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 };
  for await (const event of stream as AsyncIterable<{ type: string; delta?: string; message?: { content?: Array<{ type: string; text?: string }>; stopReason?: string; errorMessage?: string } }>) {
    if (event.type === "text_delta" && event.delta !== undefined) text += event.delta;
    if (event.type === "done" && event.message !== undefined) {
      text = (event.message.content ?? []).filter((c) => c.type === "text").map((c) => c.text ?? "").join("");
      const messageUsage = (event.message as { usage?: { input?: number; output?: number; cacheRead?: number; cacheWrite?: number; cost?: { total?: number } } }).usage;
      if (messageUsage !== undefined) {
        usage = {
          input: messageUsage.input ?? 0,
          output: messageUsage.output ?? 0,
          cacheRead: messageUsage.cacheRead ?? 0,
          cacheWrite: messageUsage.cacheWrite ?? 0,
          cost: messageUsage.cost?.total ?? 0,
        };
      }
    }
    if (event.type === "error") lastError = event.message?.errorMessage ?? "model error";
  }
  if (lastError !== null) throw new Error("MODEL_ERROR: " + lastError);
  return { text, usage };
}

export type { AgentTool };
