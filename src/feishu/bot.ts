import type pg from "pg";
import * as Lark from "@larksuiteoapi/node-sdk";
import type { AppConfig, BudgetsConfig, ServicesConfig } from "../config.js";
import { sendCard, sendText, type FeishuConfig } from "./client.js";
import { parseCommand, HELP_TEXT } from "./commands.js";
import { acceptedCard, helpCard, resultCard } from "./cards.js";
import { ingestIncident } from "../storage/ingest.js";
import { claimDueNotification, markNotificationFailure, markNotificationSent } from "../notifications/outbox.js";
import { createHash } from "node:crypto";

export interface BotDeps {
  readonly pool: pg.Pool;
  readonly appConfig: AppConfig;
  readonly services: ServicesConfig;
  readonly budgets: BudgetsConfig;
  readonly secret: string;
}

interface IncomingMessage {
  readonly chatId: string;
  readonly text: string;
  readonly messageId: string;
  readonly senderOpenId: string | null;
}

function hash(value: string): string {
  return createHash("sha256").update(value).digest("hex").slice(0, 16);
}

export class FeishuBot {
  private readonly deps: BotDeps;
  private readonly client: FeishuConfig;
  private readonly allowed: Set<string>;
  private running = false;

  constructor(deps: BotDeps) {
    this.deps = deps;
    this.client = { appId: deps.appConfig.feishu.appId ?? "", appSecret: deps.secret };
    this.allowed = new Set(deps.appConfig.feishu.allowedChatIds);
  }

  async start(): Promise<void> {
    const dispatcher = new Lark.EventDispatcher({}).register({
      "im.message.receive_v1": async (event: unknown) => {
        try {
          await this.onMessage(event as { message?: Record<string, unknown>; sender?: { sender_id?: { open_id?: string } } });
        } catch (error) {
          console.error("[bot] handle failed:", error);
        }
      },
    });
    const ws = new Lark.WSClient({ appId: this.client.appId, appSecret: this.client.appSecret, loggerLevel: Lark.LoggerLevel.info });
    await ws.start({ eventDispatcher: dispatcher });
    console.log("[bot] long connection ready");
    this.running = true;
    void this.notifyLoop();
  }

  private async onMessage(event: { message?: Record<string, unknown>; sender?: { sender_id?: { open_id?: string } } }): Promise<void> {
    const message = event.message ?? {};
    const chatId = String(message["chat_id"] ?? "");
    const messageId = String(message["message_id"] ?? "");
    const raw = typeof message["content"] === "string" ? (JSON.parse(message["content"] as string) as { text?: string }).text ?? "" : "";
    const incoming: IncomingMessage = { chatId, text: raw, messageId, senderOpenId: event.sender?.sender_id?.open_id ?? null };
    if (!this.allowed.has(chatId)) {
      console.log("[bot] ignored chat " + chatId + "（不在白名单）");
      return;
    }
    const command = parseCommand(incoming.text);
    console.log("[bot] command=" + command.kind + " chat=" + chatId);

    if (command.kind === "help") {
      await sendCard(this.client, chatId, helpCard());
      return;
    }
    if (command.kind === "unknown") return;

    if (command.kind === "diagnose") {
      const service = this.deps.services.services.find((s) => s.id === command.service || s.aliases.includes(command.service));
      if (service === undefined) {
        await sendText(this.client, chatId, "未知服务：" + command.service + "。可用：" + this.deps.services.services.map((s) => s.id).join(", "));
        return;
      }
      const now = new Date();
      const minutes = command.windowMinutes;
      const result = await ingestIncident(
        this.deps.pool,
        {
          schemaVersion: "1",
          source: "feishu",
          sourceEventId: messageId,
          environment: "lab",
          service: service.id,
          symptom: "飞书手动排查",
          severity: "warning",
          observedAt: now.toISOString(),
          window: { start: new Date(now.getTime() - minutes * 60_000).toISOString(), end: now.toISOString() },
          labels: { chat_id: chatId, message_id: messageId, requested_by: incoming.senderOpenId ?? "", window_minutes: String(minutes) },
          traceIds: [],
        },
        {
          method: "agent",
          modelConfig: { provider: this.deps.appConfig.llm.provider, model: this.deps.appConfig.llm.modelId },
          configHash: hash("feishu-bot"),
          promptHash: hash("feishu-bot"),
          destinationId: chatId,
        },
      );
      if (result.deduped && result.runId === null) {
        await sendText(this.client, chatId, "该事件已结束，未创建新的排查任务。");
        return;
      }
      console.log("[bot] ingested incident=" + result.incidentId + " run=" + result.runId + " deduped=" + result.deduped);
      return;
    }

    if (command.kind === "cancel") {
      const run = await this.resolveRun(command.runId);
      if (run === undefined) {
        await sendText(this.client, chatId, "没找到任务：" + command.runId.slice(0, 8));
        return;
      }
      const updated = await this.deps.pool.query("UPDATE analysis_runs SET cancel_requested_at = now() WHERE id = $1 AND status IN ('queued','running')", [run.id]);
      await sendText(this.client, chatId, updated.rowCount === 1 ? "已请求取消 " + run.id.slice(0, 8) : "任务不在可取消状态：" + run.id.slice(0, 8));
      return;
    }

    if (command.kind === "query") {
      const incident = await this.resolveIncident(command.incidentId);
      if (incident === undefined) {
        await sendText(this.client, chatId, "没找到事件：" + command.incidentId.slice(0, 8));
        return;
      }
      const card = await this.buildResultCard(incident.id, incident.service);
      await sendCard(this.client, chatId, card);
    }

    if (command.kind === "followup") {
      const incident = await this.resolveIncident(command.incidentId);
      if (incident === undefined) {
        await sendText(this.client, chatId, "没找到事件：" + command.incidentId.slice(0, 8));
        return;
      }
      const active = await this.deps.pool.query("SELECT id FROM analysis_runs WHERE incident_id = $1 AND status IN ('queued','running')", [incident.id]);
      if (active.rows[0] !== undefined) {
        await sendText(this.client, chatId, "该事件还在排查中，完成后再追问。");
        return;
      }
      const now = new Date();
      const windowStart = new Date(now.getTime() - 15 * 60_000).toISOString();
      const seq = await this.deps.pool.query<{ next: number }>("SELECT COALESCE(MAX(sequence),0)+1 AS next FROM analysis_runs WHERE incident_id = $1", [incident.id]);
      const input = {
        schemaVersion: "1", source: "feishu", sourceEventId: messageId, environment: "lab", service: incident.service,
        symptom: "追问：" + command.question.slice(0, 200), severity: "warning", observedAt: now.toISOString(),
        window: { start: windowStart, end: now.toISOString() },
        labels: { chat_id: chatId, message_id: messageId, followup_question: command.question.slice(0, 500) },
        traceIds: [],
      };
      const created = await this.deps.pool.query<{ id: string }>(
        "INSERT INTO analysis_runs (incident_id, sequence, reason, input_json, frozen_window, method, model_config, config_hash, prompt_hash, status) VALUES ($1,$2,'followup',$3,tstzrange($4::timestamptz,$5::timestamptz,'[)'),'agent',$6,$7,$8,'queued') RETURNING id",
        [incident.id, seq.rows[0]?.next ?? 1, JSON.stringify(input), windowStart, input.window.end, JSON.stringify({ provider: this.deps.appConfig.llm.provider, model: this.deps.appConfig.llm.modelId }), hash("feishu-followup"), hash("feishu-followup")],
      );
      const runId = created.rows[0]?.id;
      if (runId !== undefined) {
        await this.deps.pool.query(
          "INSERT INTO notification_outbox (run_id, kind, destination_id, payload, status) VALUES ($1,'accepted',$2,$3,'pending') ON CONFLICT DO NOTHING",
          [runId, chatId, JSON.stringify({ runId, incidentId: incident.id, acceptedAt: new Date().toISOString() })],
        );
      }
      console.log("[bot] followup incident=" + incident.id + " run=" + String(runId));
      await sendText(this.client, chatId, "已创建追问任务：" + (runId ?? "").slice(0, 8) + "，完成后回复结论。");
      return;
    }
  }

  /** 通知循环：消费 outbox，失败按退避重试；不会触发模型重跑。 */
  private async notifyLoop(): Promise<void> {
    while (this.running) {
      try {
        const item = await claimDueNotification(this.deps.pool, 30, this.deps.budgets.notifications.maxAttempts);
        if (item === null) {
          await new Promise((r) => setTimeout(r, 1_000));
          continue;
        }
        try {
          if (!item.destinationId.startsWith("oc_")) {
            await markNotificationSent(this.deps.pool, item, null);
            continue;
          }
          const card = item.kind === "final" ? await this.renderFinal(item.payload) : await this.renderAccepted(item.payload);
          const messageId = await sendCard(this.client, item.destinationId, card, item.id);
          await markNotificationSent(this.deps.pool, item, messageId);
          console.log("[bot] notified " + item.kind + " -> " + item.destinationId);
        } catch (error) {
          const permanent = /FEISHU_AUTH_FAILED|230002|chat not found|invalid receive_id/i.test(String(error));
          const outcome = await markNotificationFailure(this.deps.pool, {
            id: item.id,
            attempts: item.attempts,
            error: String(error),
            maxAttempts: this.deps.budgets.notifications.maxAttempts,
            schedule: this.deps.budgets.notifications.backoffSeconds,
            jitterRatio: this.deps.budgets.notifications.jitterRatio,
            permanent,
          });
          console.log("[bot] notify " + outcome + ": " + String(error).slice(0, 200));
        }
      } catch (error) {
        console.error("[bot] notify loop error:", error);
        await new Promise((r) => setTimeout(r, 2_000));
      }
    }
  }

  private async resolveIncident(idOrPrefix: string): Promise<{ id: string; service: string; symptom: string } | undefined> {
    const row = await this.deps.pool.query<{ id: string; service: string; symptom: string }>(
      "SELECT id, service, symptom FROM incidents WHERE id::text = $1 OR id::text LIKE $1 || '%' LIMIT 1",
      [idOrPrefix],
    );
    return row.rows[0];
  }

  private async resolveRun(idOrPrefix: string): Promise<{ id: string } | undefined> {
    const row = await this.deps.pool.query<{ id: string }>(
      "SELECT id FROM analysis_runs WHERE id::text = $1 OR id::text LIKE $1 || '%' LIMIT 1",
      [idOrPrefix],
    );
    return row.rows[0];
  }

  private async renderAccepted(payload: unknown): Promise<unknown> {
    const data = payload as { runId?: string; incidentId?: string };
    const incidentId = data.incidentId ?? "";
    const row = await this.deps.pool.query<{ service: string; symptom: string }>("SELECT service, symptom FROM incidents WHERE id = $1", [incidentId]);
    const incident = row.rows[0];
    return acceptedCard({
      incidentId,
      service: incident?.service ?? "unknown",
      symptom: incident?.symptom ?? "",
      windowMinutes: 10,
      runId: data.runId ?? null,
    });
  }

  private async renderFinal(payload: unknown): Promise<unknown> {
    const data = payload as { runId?: string };
    const runId = data.runId ?? "";
    const row = await this.deps.pool.query<{ incident_id: string; service: string; status: string; error_code: string | null; usage_json: unknown }>(
      "SELECT r.incident_id, i.service, r.status, r.error_code, r.usage_json FROM analysis_runs r JOIN incidents i ON i.id = r.incident_id WHERE r.id = $1",
      [runId],
    );
    const run = row.rows[0];
    if (run === undefined) return resultCard({ incidentId: runId, service: "unknown", verdict: "inconclusive", mechanism: null, summary: "run 不存在", explanation: null, evidenceCount: 0, durationSeconds: null, costUsd: null, errorCode: "RUN_NOT_FOUND" });
    if (run.status !== "completed") {
      return resultCard({ incidentId: run.incident_id, service: run.service, verdict: "inconclusive", mechanism: null, summary: "任务未完成", explanation: null, evidenceCount: 0, durationSeconds: null, costUsd: null, errorCode: run.error_code ?? run.status.toUpperCase() });
    }
    return this.buildResultCard(run.incident_id, run.service, runId);
  }

  private async buildResultCard(incidentId: string, service: string, runId?: string): Promise<unknown> {
    const diag = await this.deps.pool.query<{ payload: { verdict?: string; summary?: string; rootCause?: { mechanism?: string; explanation?: string } | null } }>(
      "SELECT payload FROM diagnoses WHERE run_id = COALESCE($2::uuid, (SELECT id FROM analysis_runs WHERE incident_id = $1 ORDER BY sequence DESC LIMIT 1))",
      [incidentId, runId ?? null],
    );
    const usage = await this.deps.pool.query<{ usage_json: unknown; started_at: Date | null; finished_at: Date | null }>(
      "SELECT usage_json, started_at, finished_at FROM analysis_runs WHERE incident_id = $1 AND ($2::uuid IS NULL OR id = $2) ORDER BY sequence DESC LIMIT 1",
      [incidentId, runId ?? null],
    );
    const evidence = await this.deps.pool.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM evidence WHERE run_id = COALESCE($2::uuid, (SELECT id FROM analysis_runs WHERE incident_id = $1 ORDER BY sequence DESC LIMIT 1))",
      [incidentId, runId ?? null],
    );
    const payload = diag.rows[0]?.payload;
    if (payload === undefined) {
      return resultCard({ incidentId, service, verdict: "inconclusive", mechanism: null, summary: "暂无诊断结果", explanation: null, evidenceCount: 0, durationSeconds: null, costUsd: null, errorCode: "NO_DIAGNOSIS" });
    }
    const usageJson = (usage.rows[0]?.usage_json ?? {}) as { tokens?: { cost?: number } };
    const started = usage.rows[0]?.started_at;
    const finished = usage.rows[0]?.finished_at;
    return resultCard({
      incidentId,
      service,
      verdict: payload.verdict ?? "inconclusive",
      mechanism: payload.rootCause?.mechanism ?? null,
      summary: payload.summary ?? "",
      explanation: payload.rootCause?.explanation ?? null,
      evidenceCount: evidence.rows[0]?.n ?? 0,
      durationSeconds: started !== null && started !== undefined && finished !== null && finished !== undefined ? (finished.getTime() - started.getTime()) / 1000 : null,
      costUsd: usageJson.tokens?.cost ?? null,
      errorCode: null,
    });
  }
}
