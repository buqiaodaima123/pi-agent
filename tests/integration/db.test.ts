import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createFauxCore, fauxAssistantMessage, fauxToolCall, type FauxResponseStep } from "@earendil-works/pi-ai/providers/faux";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import type pg from "pg";
import { createPool, withTransaction } from "../../src/storage/db.js";
import { ingestIncident } from "../../src/storage/ingest.js";
import { claimNextRun, heartbeat, LeaseLostError, reapStaleRuns } from "../../src/queue/claim.js";
import { finishRun } from "../../src/storage/finish.js";
import { claimDueNotification, markNotificationSent } from "../../src/notifications/outbox.js";
import type { IncidentInput } from "../../src/domain/incident.js";
import type { Diagnosis } from "../../src/domain/diagnosis.js";
import { runDiagnosis } from "../../src/agent/runner.js";
import { loadAppConfig, loadBudgets, loadServices, loadTelemetryMapping } from "../../src/config.js";
import { buildServer } from "../../src/api/server.js";
import type { HypothesisChange } from "../../src/domain/investigation.js";
import { Investigation } from "../../src/storage/investigation.js";

const databaseUrl = process.env["PIOPS_TEST_DATABASE_URL"];
const enabled = databaseUrl !== undefined;

// 没有可用 PostgreSQL 时显式跳过（§18.2），不得用内存 Map 冒充
describe.skipIf(!enabled)("PostgreSQL 集成：入库/领取/完成/通知", () => {
  let pool: pg.Pool;

  const input: IncidentInput = {
    schemaVersion: "1",
    source: "alertmanager",
    sourceEventId: "evt-int-1",
    environment: "lab",
    service: "product-catalog",
    symptom: "商品详情请求失败",
    severity: "critical",
    observedAt: "2026-11-16T12:10:00.000Z",
    window: { start: "2026-11-16T12:00:00.000Z", end: "2026-11-16T12:10:00.000Z" },
    labels: { alertname: "HighErrorRate", receiver: "piops" },
    traceIds: [],
    externalAlert: { fingerprint: "fp-int-1", startsAt: "2026-11-16T12:00:00.000Z", status: "firing" },
  };

  const diagnosis: Diagnosis = {
    schemaVersion: "1",
    verdict: "diagnosed",
    summary: "部署代码读取了未迁移的列",
    affectedServices: ["product-catalog"],
    rootCause: {
      service: "product-catalog",
      mechanism: "schema_code_mismatch",
      explanation: "display_name 列不存在",
      evidenceIds: ["e1", "e2"],
    },
    findings: [{ statement: "日志出现缺列错误", assessment: "observed", evidenceIds: ["e1"] }],
    alternatives: [],
    missingEvidence: [],
    nextActions: [{ action: "执行迁移", rationale: "恢复查询", evidenceIds: ["e2"], requiresHuman: true }],
  };

  beforeAll(async () => {
    if (!enabled) return;
    pool = createPool({ connectionString: databaseUrl as string });
    const dir = join(process.cwd(), "migrations");
    for (const file of readdirSync(dir).filter((name) => name.endsWith(".sql")).sort()) {
      await pool.query(readFileSync(join(dir, file), "utf8"));
    }
    await pool.query("TRUNCATE notification_outbox, diagnoses, evidence, tool_calls, run_events, run_attempts, analysis_runs, incidents, ingress_receipts, operational_samples CASCADE");
  });

  afterAll(async () => {
    if (enabled) await pool.end();
  });

  it("同一告警重复投递只创建一个 run，delivery_count 递增", async () => {
    const first = await ingestIncident(pool, input, {
      method: "agent",
      modelConfig: { provider: "anthropic", model: "test" },
      configHash: "cfg",
      promptHash: "prompt",
      destinationId: "chat-1",
    });
    const second = await ingestIncident(pool, input, {
      method: "agent",
      modelConfig: { provider: "anthropic", model: "test" },
      configHash: "cfg",
      promptHash: "prompt",
      destinationId: "chat-1",
    });
    expect(second.runId).toBe(first.runId);
    expect(second.deliveryCount).toBe(2);
    expect(second.deduped).toBe(true);

    const runs = await pool.query("SELECT count(*)::int AS n FROM analysis_runs");
    expect(runs.rows[0]?.n).toBe(1);
  });

  it("领取后写入 attempt，旧 token 无法再发 heartbeat", async () => {
    const claimed = await claimNextRun(pool, { workerId: "w1", leaseSeconds: 30, deadlineSeconds: 180, maxAttempts: 2 });
    expect(claimed).not.toBeNull();
    const run = claimed as NonNullable<typeof claimed>;

    expect(await heartbeat(pool, run.runId, run.leaseToken, 30)).toBe(true);
    expect(await heartbeat(pool, run.runId, "00000000-0000-0000-0000-000000000000", 30)).toBe(false);

    const attempts = await pool.query("SELECT count(*)::int AS n FROM run_attempts WHERE run_id = $1", [run.runId]);
    expect(attempts.rows[0]?.n).toBe(1);
  });

  it("关联依赖告警只触发一次任务，部分恢复保持事件开启，迟到 firing 不重开", async () => {
    const options = { method: "agent", modelConfig: {}, configHash: "test", promptHash: "test", destinationId: null };
    const catalog = { ...input, externalAlert: { ...input.externalAlert!, fingerprint: "correlation-catalog" },
      labels: { alertname: "HighErrorRate", receiver: "integration-correlation" } };
    const checkout = { ...catalog, service: "checkout", externalAlert: { ...catalog.externalAlert, fingerprint: "correlation-checkout" } };
    const [one, two] = await Promise.all([
      ingestIncident(pool, catalog, { ...options, relatedServices: ["checkout"] }),
      ingestIncident(pool, checkout, { ...options, relatedServices: ["product-catalog"] }),
    ]);
    expect(one.incidentId).toBe(two.incidentId);
    expect(one.runId).toBe(two.runId);
    expect([one.deduped, two.deduped].sort()).toEqual([false, true]);
    const recover = (alert: IncidentInput): IncidentInput => ({
      ...alert, externalAlert: { ...alert.externalAlert!, status: "resolved", endsAt: "2026-11-16T12:11:00Z" },
    });
    expect((await ingestIncident(pool, recover(checkout), options)).externalStatus).toBe("open");
    expect((await ingestIncident(pool, recover(catalog), options)).externalStatus).toBe("resolved");
    expect((await ingestIncident(pool, checkout, options)).externalStatus).toBe("resolved");
    await pool.query("DELETE FROM incidents WHERE id=$1", [one.incidentId]);
  });

  it("Pi 取证、保存诊断与通知，追问能读取旧摘要并拒绝直接引用旧证据", async () => {
    const uniqueInput = { ...input, source: "api" as const, labels: { chat_id: "integration-chat", invocation: "harness" } };
    const started = await ingestIncident(pool, uniqueInput, {
      method: "agent", modelConfig: {}, configHash: "test", promptHash: "test", destinationId: "integration-chat",
    });
    const claimed = await claimNextRun(pool, { runId: started.runId!, workerId: "pi-test", leaseSeconds: 30, deadlineSeconds: 120, maxAttempts: 1 });
    expect(claimed).not.toBeNull();
    const fake = createFauxCore({ provider: "faux", models: [{ id: "integration", name: "Integration" }] });
    const parameters = { service: input.service, metric: "http_error_rate", ...input.window, hypothesisId: "H1", verificationQuestion: "检查商品服务是否出现错误率升高" };
    const draft = { ...diagnosis, verdict: "inconclusive", summary: "错误率升高，缺少互补的运行证据。", rootCause: null,
      findings: [], nextActions: [], missingEvidence: ["错误调用链"] };
    fake.setResponses([
      fauxAssistantMessage([
        fauxToolCall("manage_hypotheses", { changes: [{ action: "create", service: input.service, mechanism: "schema_code_mismatch", claim: "商品服务部署与表结构不匹配" }] }),
        fauxToolCall("query_metrics", parameters),
        fauxToolCall("query_metrics", { ...parameters, start: parameters.start.replace("Z", "+00:00"), verificationQuestion: "第二次检查相同窗口" }),
      ], { stopReason: "toolUse" }),
      fauxAssistantMessage([fauxToolCall("submit_diagnosis", { draftJson: JSON.stringify(draft) })], { stopReason: "toolUse" }),
    ]);
    const observed = Date.parse(input.window.start) / 1_000;
    const upstream = vi.fn(async () => new Response(JSON.stringify({ status: "success",
      data: { result: [{ metric: { service_name: input.service }, values: [[observed, "0.05"], [observed + 15, "0.2"]] }] },
    })));
    vi.stubGlobal("fetch", upstream);
    vi.stubEnv("DATABASE_URL", databaseUrl!);
    vi.stubEnv("API_BEARER_TOKEN", "test");
    vi.stubEnv("ALERT_WEBHOOK_TOKEN", "test");
    vi.stubEnv("FEISHU_ENABLED", "false");
    vi.stubEnv("LLM_MODE", "mock");
    vi.stubEnv("BUSINESS_DB_READONLY_URL", undefined);
    try {
      const rootDir = process.cwd();
      const deps = { pool, config: loadAppConfig(), rootDir,
        budgets: loadBudgets(rootDir), services: loadServices(rootDir), mapping: loadTelemetryMapping(rootDir) };
      await runDiagnosis({ ...deps,
        modelRuntime: { model: fake.getModel(), streamFn: fake.streamSimple, kind: "faux" },
      }, claimed!);
      expect(upstream).toHaveBeenCalledTimes(1);
      const url = new URL((upstream.mock.calls[0] as unknown as [string])[0]);
      expect(url.pathname).toBe("/api/v1/query_range");
      expect(url.searchParams.get("start")).toBe(input.window.start);
      expect(url.searchParams.get("end")).toBe(input.window.end);
      const saved = await pool.query("SELECT id, provider_tool_call_id, facts FROM evidence WHERE run_id=$1", [started.runId]);
      expect(saved.rows).toHaveLength(1);
      expect(saved.rows[0]).toMatchObject({ provider_tool_call_id: expect.any(String), facts: { max: 0.2, min: 0.05 } });
      expect((await pool.query("SELECT error_code FROM tool_calls WHERE run_id=$1 AND status='error'", [started.runId])).rows)
        .toEqual([{ error_code: "DUPLICATE_QUERY" }]);
      expect((await pool.query("SELECT payload->>'verdict' AS verdict FROM diagnoses WHERE run_id=$1", [started.runId])).rows)
        .toEqual([{ verdict: "inconclusive" }]);
      expect((await pool.query("SELECT kind FROM notification_outbox WHERE run_id=$1 ORDER BY kind", [started.runId])).rows)
        .toEqual([{ kind: "accepted" }, { kind: "final" }]);

      const app = buildServer({ ...deps, capabilities: { feishuConfigured: false, telemetryVerified: false, modelConfigured: false, modelLiveVerified: false } });
      try {
        const followup = await app.inject({ method: "POST", url: "/v1/incidents/" + started.incidentId + "/followups",
          headers: { authorization: "Bearer test" }, payload: { text: "当前恢复了吗？" } });
        expect(followup.statusCode).toBe(202);
        const runId: string = followup.json().runId;
        const next = await claimNextRun(pool, { runId, workerId: "pi-followup-test", leaseSeconds: 30, deadlineSeconds: 120, maxAttempts: 1 });
        const invalid = { ...draft, findings: [{ statement: "旧错误率", assessment: "observed", evidenceIds: [saved.rows[0].id] }] };
        fake.setResponses([
          fauxAssistantMessage([fauxToolCall("submit_diagnosis", { draftJson: JSON.stringify(invalid) })], { stopReason: "toolUse" }),
          fauxAssistantMessage([fauxToolCall("submit_diagnosis", { draftJson: JSON.stringify(draft) })], { stopReason: "toolUse" }),
        ]);
        const captured: string[] = [];
        await runDiagnosis({ ...deps, modelRuntime: { model: fake.getModel(), kind: "faux",
          streamFn: (model, context, options) => {
            captured.push(JSON.stringify(context.messages));
            return fake.streamSimple(model, context, options);
          },
        } }, next!);
        expect(captured[0]).toContain("该事件上次的诊断");
        expect(captured[0]).toContain(draft.summary);
        expect(captured[0]).not.toContain(saved.rows[0].id);
        expect((await pool.query("SELECT error_code FROM tool_calls WHERE run_id=$1 AND status='error'", [runId])).rows)
          .toEqual([{ error_code: "INVALID_ARGUMENT" }]);
      } finally {
        await app.close();
      }
    } finally {
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
      await pool.query("DELETE FROM incidents WHERE id=$1", [started.incidentId]);
    }
  });

  it.each(["diagnosed", "refuted", "insufficient", "exhausted", "oversized_error"] as const)("假设驱动案例 %s 经过 API、Pi Loop、PostgreSQL 与 Outbox", async (scenario) => {
    vi.stubEnv("DATABASE_URL", databaseUrl!);
    vi.stubEnv("API_BEARER_TOKEN", "test");
    vi.stubEnv("ALERT_WEBHOOK_TOKEN", "test");
    vi.stubEnv("FEISHU_ENABLED", "false");
    vi.stubEnv("LLM_MODE", "mock");
    vi.stubEnv("BUSINESS_DB_READONLY_URL", undefined);
    const rootDir = process.cwd();
    const config = loadAppConfig();
    const defaults = loadBudgets(rootDir);
    const budgets = scenario === "exhausted"
      ? { ...defaults, run: { ...defaults.run, maxToolCalls: 1, maxModelRequests: 3, reservedModelRequestsForResult: 1 } }
      : defaults;
    const mapping = loadTelemetryMapping(rootDir);
    const deps = { pool, config, budgets, mapping, services: loadServices(rootDir), rootDir };
    const app = buildServer({ ...deps, capabilities: { feishuConfigured: false, telemetryVerified: false, modelConfigured: false, modelLiveVerified: false } });
    const payload: IncidentInput = { ...input, source: "api", sourceEventId: "hypothesis-" + scenario, service: "checkout",
      symptom: "结算请求超时", labels: { fixture: scenario, chat_id: "oc_test" }, externalAlert: undefined };
    const headers = { authorization: "Bearer test" };
    let incidentId: string | undefined;
    try {
      const ingested = await app.inject({ method: "POST", url: "/v1/incidents",
        headers: { ...headers, "idempotency-key": "hypothesis-" + scenario }, payload });
      expect(ingested.statusCode).toBe(202);
      const runId: string = ingested.json().runId;
      incidentId = ingested.json().incidentId;
      const claimed = await claimNextRun(pool, { runId, workerId: "hypothesis-test", leaseSeconds: 30, deadlineSeconds: 120, maxAttempts: 2 });
      expect(claimed).not.toBeNull();

      const at = Date.parse(payload.window.start) + 15_000;
      if (scenario === "diagnosed") {
        const sample = { instances: [{ instance: "payment-1", running: false, state: "exited", finishedAt: new Date(at - 1_000).toISOString() }] };
        await pool.query(
          "INSERT INTO operational_samples(environment,service,source,observed_at,payload) VALUES ('lab','payment','docker_runtime',$1,$3),('lab','payment','docker_runtime',$2,$3)",
          [new Date(at + 1_000), new Date(at + 2_000), JSON.stringify(sample)]);
      }
      const traceId = "aa00000000000001";
      const span = (spanID: string, service: string, operationName: string, duration: number,
        codes: { key: string; value: unknown }[], parent?: string) => ({
        spanID, startTime: at * 1_000, duration: duration * 1_000, operationName, processID: service, tags: codes,
        references: parent ? [{ refType: "CHILD_OF", spanID: parent }] : [],
      });
      const trace = {
        traceID: traceId,
        processes: { checkout: { serviceName: "checkout" }, shipping: { serviceName: "shipping" } },
        spans: [span("checkout", "checkout", "POST /checkout", 1_600, [{ key: "http.status_code", value: 500 }]),
          span("payment-client", "checkout", "oteldemo.PaymentService/Charge", 1_550, [{ key: "rpc.grpc.status_code", value: 14 }], "checkout"),
          span("shipping", "shipping", "GetQuote", 30, [{ key: "rpc.grpc.status_code", value: 0 }], "checkout")],
      };
      const telemetry = vi.fn(async (url: string) => {
        const parsed = new URL(url);
        if (scenario === "oversized_error") throw new Error("upstream unavailable " + "超长错误详情".repeat(30_000));
        if (parsed.pathname.endsWith("_search")) return Response.json({ hits: { total: { value: 1 }, hits: [{ _source: {
          [mapping.sources.opensearch.fields.timestamp!]: new Date(at).toISOString(),
          [mapping.sources.opensearch.fields.body!]: "payment connection refused while placing order", severity: { text: "ERROR" }, traceId,
        } }] } });
        if (parsed.pathname.endsWith("/api/traces") || parsed.pathname.endsWith("/api/traces/" + traceId)) return Response.json({ data: [trace] });
        if (parsed.pathname.endsWith("/api/v1/query_range")) return Response.json({ status: "success",
          data: { result: scenario === "insufficient" || scenario === "exhausted" ? [] : [
            { metric: { service_name: "payment" }, values: [[at / 1_000, "0"], [at / 1_000 + 15, "0"]] },
          ] } });
        throw new Error("Unexpected fixture request " + parsed.pathname);
      });
      vi.stubGlobal("fetch", telemetry);

      const fake = createFauxCore({ provider: "faux", models: [{ id: "hypotheses", name: "Hypothesis integration" }] });
      const respond = (...calls: ReturnType<typeof fauxToolCall>[]) => fauxAssistantMessage(calls, { stopReason: "toolUse" });
      const changes = (...updates: HypothesisChange[]) => fauxToolCall("manage_hypotheses", { changes: updates });
      const query = (tool: string, hypothesisId: string, verificationQuestion: string, params: Record<string, unknown>) =>
        fauxToolCall(tool, { ...params, hypothesisId, verificationQuestion });
      const inconclusive = (missingEvidence: string[]) => ({ schemaVersion: "1", verdict: "inconclusive", summary: "证据不足，保留故障候选",
        affectedServices: ["checkout"], rootCause: null, findings: [], alternatives: [], nextActions: [], missingEvidence });
      const submit = (draft: object) => fauxToolCall("submit_diagnosis", { draftJson: JSON.stringify(draft) });
      const ids = async () => {
        const found = await pool.query<{ id: string; tool: string }>("SELECT id, tool FROM evidence WHERE run_id=$1", [runId]);
        return Object.fromEntries(found.rows.map((item) => [item.tool, item.id]));
      };
      const payment: HypothesisChange = { action: "create", service: "payment", mechanism: "dependency_unavailable", claim: "支付接口建立连接失败" };
      const shipping: HypothesisChange = { action: "create", service: "shipping", mechanism: "dependency_latency", claim: "配送服务自身处理耗时过长" };
      const steps: FauxResponseStep[] = [];
      if (scenario === "oversized_error") {
        steps.push(respond(changes(payment), query("search_logs", "H1", "结算日志是否存在支付连接失败", { service: "checkout", ...payload.window })));
        steps.push((context) => {
          const result = context.messages.find((item) => item.role === "toolResult" && item.toolName === "search_logs");
          expect(JSON.stringify(result)).toContain("BACKEND_UNAVAILABLE");
          expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThan(2_100);
          return respond(submit(inconclusive(["日志源暂时不可用"])));
        });
      } else if (scenario === "insufficient" || scenario === "exhausted") {
        steps.push(respond(changes(payment), query("query_metrics", "H1", "支付窗口内是否有错误率样本", { service: "payment", metric: "http_error_rate", ...payload.window })));
        if (scenario === "insufficient") {
          steps.push(respond(submit(inconclusive(["支付运行指标、错误日志和调用链样本"]))));
        } else {
          steps.push(respond(query("find_traces", "H1", "结算链路中是否有失败的支付调用", { service: "checkout", ...payload.window })));
          steps.push((context) => {
            const tools = context.messages.flatMap((message) => message.role === "system" ? message.toolsAdded ?? [] : []);
            expect(tools.map((tool) => tool.name)).toEqual(["submit_diagnosis"]);
            return fauxAssistantMessage("预算用完，没有足够证据。", { stopReason: "stop" });
          });
        }
      } else {
        steps.push(respond(changes(payment, shipping),
          query("search_logs", "H1", "结算日志是否出现支付连接拒绝", { service: "checkout", ...payload.window }),
          query("find_traces", "H2", "结算失败的样本里是否可以定位到配送段", { service: "checkout", ...payload.window })));
        steps.push(async (context) => {
          const evidence = await ids();
          const view = JSON.stringify(context.messages.at(-1));
          expect(view).toContain("结算日志是否出现支付连接拒绝");
          expect(view).toContain(evidence.search_logs);
          return respond(changes(
            { action: "revise", id: "H1", claim: "结算调用支付 RPC 时连接被拒绝", reason: "结算日志记录支付连接拒绝" },
            { action: "assess", id: "H1", evidenceId: evidence.search_logs, relation: "supports", reason: "调用方日志明确指出支付连接拒绝" },
          ), query("get_trace", "H2", "配送跨度是否占主要耗时，还是另一个依赖调用失败", { traceId }),
          ...(scenario === "diagnosed" ? [query("query_metrics", "H1", "独立容器状态能否佐证支付不可达",
            { service: "payment", metric: "service_runtime", ...payload.window })] : []));
        });
        if (scenario === "refuted") {
          steps.push(respond(query("query_metrics", "H1", "检查同一窗口是否存在独立的相反支付信号",
            { service: "payment", metric: "http_error_rate", ...payload.window })));
        }
        steps.push(async () => {
          const evidence = await ids();
          return respond(changes(
            { action: "assess", id: "H1", evidenceId: evidence.get_trace, relation: "supports", reason: "支付客户端 span 返回 gRPC 14" },
            { action: "assess", id: "H2", evidenceId: evidence.find_traces, relation: "context", reason: "摘要找到可进一步展开的调用链" },
            { action: "assess", id: "H2", evidenceId: evidence.get_trace, relation: "refutes", reason: "配送 span 成功且仅耗时 30ms" },
            { action: "exclude", id: "H2", reason: "采样故障链路显示主要耗时和报错来自支付调用" },
            ...(scenario === "diagnosed" ? [
              { action: "assess" as const, id: "H1", evidenceId: evidence.query_metrics, relation: "supports" as const,
                reason: "独立采集的支付容器在故障窗口内退出" },
            ] : []),
            ...(scenario === "refuted" ? [
              { action: "assess" as const, id: "H1", evidenceId: evidence.query_metrics, relation: "refutes" as const,
                reason: "同一时间支付指标记录无错误，仍需核对样本是否属于相同请求路径" },
            ] : []),
          ));
        });
        steps.push(async (context) => {
          const view = JSON.stringify(context.messages.at(-1));
          expect(view).toContain("本轮诊断状态");
          expect(view).toContain("excluded");
          expect(view).toContain(scenario === "refuted" ? "challenged" : "supported");
          const evidence = await ids();
          return respond(submit({
            ...inconclusive([]), verdict: "diagnosed", summary: "结算至支付的 RPC 连接建立失败", affectedServices: ["checkout", "payment"],
            rootCause: { hypothesisId: "H1", service: "payment", mechanism: "dependency_unavailable",
              explanation: "调用方连接失败，独立容器状态可核查支付进程是否已退出",
              evidenceIds: [evidence.search_logs, evidence.get_trace, ...(scenario === "diagnosed" ? [evidence.query_metrics] : [])] },
            findings: [{ statement: "结算日志报告支付连接被拒绝", assessment: "observed", evidenceIds: [evidence.search_logs] }],
          }));
        });
        if (scenario === "refuted") steps.push((context) => {
          expect(JSON.stringify(context.messages)).toContain("尚有未解决的反证");
          return respond(submit(inconclusive(["支付错误率指标与故障调用链之间的样本差异"])));
        });
      }
      fake.setResponses(steps);
      await runDiagnosis({ ...deps, modelRuntime: { model: fake.getModel(), streamFn: fake.streamSimple, kind: "faux" } }, claimed!);

      const response = await app.inject({ method: "GET", url: "/v1/runs/" + runId, headers });
      expect(response.statusCode).toBe(200);
      const actual = response.json();
      expect(actual.run.status).toBe("completed");
      expect(actual.diagnosis.verdict).toBe(scenario === "diagnosed" ? "diagnosed" : "inconclusive");
      expect(actual.investigation.probes.every((probe: { question: string; status: string }) => !!probe.question && probe.status !== "started")).toBe(true);
      expect(actual.run.usage_json.modelBudget[0]).toMatchObject({ sent: true, stage: expect.any(String),
        before: expect.any(Number), after: expect.any(Number), requestAndToolBudget: expect.any(Object) });
      const reviews = (await pool.query<{ type: string; payload: { passed?: boolean; audits?: { ready: boolean; refutations: string[] }[] } }>(
        "SELECT type,payload FROM run_events WHERE run_id=$1 AND type IN ('evidence_review','diagnosis_review') ORDER BY seq", [runId])).rows;
      expect(reviews.some((event) => event.type === "evidence_review")).toBe(true);
      if (scenario === "diagnosed") {
        expect(reviews.some((event) => event.type === "diagnosis_review" && event.payload.passed)).toBe(true);
        expect(reviews.some((event) => event.payload.audits?.some((audit) => audit.ready))).toBe(true);
        expect(actual.diagnosis.rootCause).toMatchObject({ hypothesisId: "H1", service: "payment", mechanism: "dependency_unavailable" });
        expect(actual.investigation.hypotheses).toMatchObject([{ id: "H1", status: "supported", revision: 2 }, { id: "H2", status: "excluded" }]);
      }
      if (scenario === "refuted") {
        expect(actual.investigation.hypotheses[0].status).toBe("challenged");
        const refutation = (await ids()).query_metrics;
        expect(reviews.some((event) => event.payload.audits?.some((audit) => audit.refutations.includes(refutation!)))).toBe(true);
        expect(actual.run.usage_json.modelBudget.map((round: { projection?: { critical: { retainedRefutations: string[] } } }) =>
          round.projection?.critical.retainedRefutations ?? []).flat()).toContain(refutation);
        expect(actual.toolCalls.some((call: { name: string; error_code: string }) => call.name === "submit_diagnosis" && call.error_code === "INVALID_ARGUMENT")).toBe(true);
      }
      if (scenario === "insufficient" || scenario === "exhausted") {
        expect(actual.investigation.probes).toMatchObject([{ tool: "query_metrics", status: "error", errorCode: "DATA_NOT_READY", evidenceIds: [] }]);
        expect(telemetry).toHaveBeenCalledTimes(1);
      }
      if (scenario === "exhausted") {
        expect(actual.diagnosis.summary).toContain("达到取证预算");
        expect(actual.toolCalls.some((call: { error_code: string }) => call.error_code === "BUDGET_EXCEEDED")).toBe(true);
      }
      if (scenario === "oversized_error") {
        expect(telemetry).toHaveBeenCalledTimes(1);
        expect(actual.investigation.probes).toMatchObject([{ status: "error", errorCode: "BACKEND_UNAVAILABLE", evidenceIds: [] }]);
      }
      expect((await pool.query("SELECT kind FROM notification_outbox WHERE run_id=$1 AND kind='final'", [runId])).rows).toEqual([{ kind: "final" }]);
    } finally {
      await app.close();
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
      if (incidentId) await pool.query("DELETE FROM incidents WHERE id=$1", [incidentId]);
    }
  });

  it("新租约隔离前一次假设历史，过期 Worker 不能覆盖新排查状态", async () => {
    const started = await ingestIncident(pool, { ...input, source: "api", labels: { fixture: "hypothesis-takeover" } }, {
      method: "agent", modelConfig: {}, configHash: "test", promptHash: "test", destinationId: null,
    });
    const claim = (workerId: string) => claimNextRun(pool, { workerId, runId: started.runId!, leaseSeconds: 30, deadlineSeconds: 120, maxAttempts: 2 });
    try {
      const first = (await claim("investigation-old"))!;
      const previous = new Investigation(pool, first, [input.service]);
      const create: HypothesisChange = { action: "create", service: input.service, mechanism: "database_lock", claim: "商品查询等待数据库锁" };
      await previous.update([create], []);
      await pool.query("UPDATE analysis_runs SET lease_until=now() - interval '1 second' WHERE id=$1", [started.runId]);
      const second = (await claim("investigation-new"))!;
      expect(second.attemptId).not.toBe(first.attemptId);
      const current = new Investigation(pool, second, [input.service]);
      expect(current.snapshot().hypotheses).toEqual([]);
      await current.update([{ ...create, mechanism: "schema_code_mismatch", claim: "商品查询引用缺失字段" }], []);
      await expect(previous.update([{ action: "revise", id: "H1", claim: "旧进程尝试更新", reason: "过期写入" }], [])).rejects.toBeInstanceOf(LeaseLostError);
      const snapshots = await pool.query("SELECT count(*)::int AS count FROM investigation_snapshots WHERE run_id=$1", [started.runId]);
      expect(snapshots.rows[0].count).toBe(2);
    } finally {
      await pool.query("DELETE FROM incidents WHERE id=$1", [started.incidentId]);
    }
  });

  it("完成时写 diagnosis 与 final outbox，且不能被旧 lease 覆盖", async () => {
    const claimed = await claimNextRun(pool, { workerId: "w2", leaseSeconds: 30, deadlineSeconds: 180, maxAttempts: 2 });
    // 已有 attempt 未完成时不会再被领取
    expect(claimed).toBeNull();

    const running = await pool.query<{ id: string; lease_token: string }>(
      "SELECT id, lease_token FROM analysis_runs WHERE status = 'running' LIMIT 1",
    );
    const run = running.rows[0];
    expect(run).toBeDefined();
    const result = await finishRun(pool, {
      runId: (run as { id: string }).id,
      leaseToken: (run as { lease_token: string }).lease_token,
      diagnosis,
      usage: { destinationId: "chat-1", tokens: 1234 },
      validationVersion: "diagnosis-v1",
    });
    expect(result.completed).toBe(true);

    await expect(
      finishRun(pool, {
        runId: (run as { id: string }).id,
        leaseToken: "00000000-0000-0000-0000-000000000000",
        diagnosis,
        usage: { destinationId: "chat-1" },
        validationVersion: "diagnosis-v1",
      }),
    ).rejects.toBeInstanceOf(LeaseLostError);

    const outbox = await pool.query("SELECT status FROM notification_outbox WHERE run_id = $1 AND kind = 'final'", [(run as { id: string }).id]);
    expect(outbox.rows[0]?.status).toBe("pending");
  });

  it("outbox 可被领取并标记发送成功", async () => {
    const claimed = await claimDueNotification(pool, 30);
    expect(claimed).not.toBeNull();
    if (claimed !== null) {
      await pool.query("UPDATE notification_outbox SET lease_until=now() - interval '1 second' WHERE id=$1", [claimed.id]);
      const recovered = await claimDueNotification(pool, 30);
      expect(recovered?.id).toBe(claimed.id);
      expect(recovered?.attempts).toBe(claimed.attempts + 1);
      expect(await markNotificationSent(pool, claimed, "om_old")).toBe(false);
      expect(await markNotificationSent(pool, recovered!, "om_123")).toBe(true);
      const row = await pool.query("SELECT status, remote_message_id FROM notification_outbox WHERE id = $1", [claimed.id]);
      expect(row.rows[0]).toMatchObject({ status: "sent", remote_message_id: "om_123" });
    }
  });

  it("过期任务的回收是幂等的", async () => {
    await withTransaction(pool, async (client) => {
      await client.query("UPDATE analysis_runs SET deadline_at = now() - interval '1 second' WHERE status = 'queued'");
    });
    const first = await reapStaleRuns(pool, { maxAttempts: 2 });
    const second = await reapStaleRuns(pool, { maxAttempts: 2 });
    expect(second.timedOut).toBe(0);
    expect(first.timedOut).toBeGreaterThanOrEqual(0);
  });
});
