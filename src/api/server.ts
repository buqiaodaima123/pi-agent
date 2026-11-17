import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from "fastify";
import type pg from "pg";
import { createHash, randomUUID } from "node:crypto";
import { incidentInputSchema, validateIncidentInput, type IncidentInput } from "../domain/incident.js";
import { ingestIncident } from "../storage/ingest.js";
import type { AppConfig, BudgetsConfig, ServicesConfig, TelemetryMapping } from "../config.js";

export interface ApiDeps {
  readonly pool: pg.Pool;
  readonly config: AppConfig;
  readonly services: ServicesConfig;
  readonly budgets: BudgetsConfig;
  readonly mapping: TelemetryMapping;
  readonly capabilities: { modelConfigured: boolean; modelLiveVerified: false; feishuConfigured: boolean; telemetryVerified: boolean };
}

const MAX_BODY = 256 * 1024;

function hash(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function error(reply: FastifyReply, status: number, code: string, message: string, requestId: string): FastifyReply {
  return reply.status(status).send({ error: { code, message, requestId } });
}

function bearer(request: FastifyRequest): string | null {
  const header = request.headers.authorization;
  if (header === undefined || !header.startsWith("Bearer ")) return null;
  return header.slice("Bearer ".length);
}

interface AlertmanagerAlert {
  status: "firing" | "resolved";
  labels: Record<string, string>;
  annotations?: Record<string, string>;
  startsAt: string;
  endsAt?: string;
  fingerprint?: string;
}

interface AlertmanagerPayload {
  receiver?: string;
  status?: string;
  alerts?: AlertmanagerAlert[];
  commonLabels?: Record<string, string>;
}

/** Alertmanager 原生 payload → IncidentInput[]；逐条处理，不只读 commonLabels（规格 §7.1）。 */
export function normalizeAlertmanager(
  payload: AlertmanagerPayload,
  services: ServicesConfig,
  now: Date,
): { accepted: IncidentInput[]; rejected: Array<{ index: number; reason: string }> } {
  const accepted: IncidentInput[] = [];
  const rejected: Array<{ index: number; reason: string }> = [];
  const alerts = Array.isArray(payload.alerts) ? payload.alerts : [];
  alerts.forEach((alert, index) => {
    const service = alert.labels["service"] ?? alert.labels["service_name"] ?? payload.commonLabels?.["service"];
    if (service === undefined || !services.services.some((s) => s.id === service)) {
      rejected.push({ index, reason: "unknown service: " + String(service) });
      return;
    }
    const startsAt = new Date(alert.startsAt);
    if (Number.isNaN(startsAt.getTime())) {
      rejected.push({ index, reason: "invalid startsAt" });
      return;
    }
    const end = alert.status === "resolved" && alert.endsAt !== undefined ? new Date(alert.endsAt) : now;
    const windowStart = new Date(Math.max(startsAt.getTime(), end.getTime() - 30 * 60 * 1000));
    const input: IncidentInput = {
      schemaVersion: "1",
      source: "alertmanager",
      sourceEventId: alert.fingerprint ?? "alert-" + index + "-" + startsAt.getTime(),
      environment: "lab",
      service,
      symptom: (alert.annotations?.["summary"] ?? alert.annotations?.["description"] ?? alert.labels["alertname"] ?? "告警触发").slice(0, 2000),
      severity: alert.labels["severity"] === "critical" ? "critical" : alert.labels["severity"] === "warning" ? "warning" : "info",
      observedAt: startsAt.toISOString(),
      window: { start: windowStart.toISOString(), end: end.toISOString() },
      labels: { ...(payload.commonLabels ?? {}), ...alert.labels, ...(payload.receiver === undefined ? {} : { receiver: payload.receiver }) },
      traceIds: [],
      externalAlert: {
        fingerprint: alert.fingerprint ?? hash(JSON.stringify(alert.labels)).slice(0, 32),
        startsAt: startsAt.toISOString(),
        ...(alert.endsAt === undefined ? {} : { endsAt: alert.endsAt }),
        status: alert.status,
      },
    };
    const validated = validateIncidentInput(input);
    if (!validated.ok) rejected.push({ index, reason: validated.issues.map((i) => i.path + " " + i.message).join("; ") });
    else accepted.push(validated.value);
  });
  return { accepted, rejected };
}

export function buildServer(deps: ApiDeps): FastifyInstance {
  const app = Fastify({ logger: false, bodyLimit: MAX_BODY });
  // 允许无 body 的 POST（如 cancel）：空 JSON 体按 {} 处理
  app.addContentTypeParser("application/json", { parseAs: "string" }, (_request, body, done) => {
    const text = body.toString().trim();
    if (text === "") return done(null, {});
    try {
      done(null, JSON.parse(text));
    } catch (error) {
      done(error as Error, undefined);
    }
  });
  const requestIdOf = (request: FastifyRequest): string => String(request.id);

  app.get("/health/live", async () => ({ status: "live" }));

  app.get("/health/ready", async (_request, reply) => {
    const checks: Record<string, string> = {};
    let degraded = false;
    try {
      await deps.pool.query("select 1");
      checks["database"] = "ok";
    } catch {
      checks["database"] = "fail";
      return reply.status(503).send({ status: "not_ready", checks, capabilities: deps.capabilities });
    }
    checks["telemetryMapping"] = deps.mapping.verified ? "ok" : "degraded";
    if (!deps.mapping.verified) degraded = true;
    return reply.send({
      status: degraded ? "degraded" : "ready",
      checks,
      capabilities: deps.capabilities,
      mode: deps.config.llm.mode,
    });
  });

  app.post("/v1/webhooks/alertmanager", async (request, reply) => {
    if (bearer(request) !== deps.config.alertWebhookToken) {
      return error(reply, 401, "UNAUTHORIZED", "invalid webhook token", requestIdOf(request));
    }
    const payload = request.body as AlertmanagerPayload;
    const alerts = Array.isArray(payload?.alerts) ? payload.alerts : [];
    if (alerts.length > 100) return error(reply, 413, "TOO_MANY_ALERTS", "max 100 alerts per request", requestIdOf(request));
    const { accepted, rejected } = normalizeAlertmanager(payload, deps.services, new Date());
    const results: Array<Record<string, unknown>> = [];
    for (const [index, input] of accepted.entries()) {
      try {
        const result = await ingestIncident(deps.pool, input, {
          method: "agent",
          modelConfig: { provider: deps.config.llm.provider, model: deps.config.llm.modelId || "unset" },
          configHash: "webhook",
          promptHash: "webhook",
          destinationId: deps.config.feishu.alertChatId,
        });
        results.push({ index, accepted: true, ...result });
      } catch (err) {
        results.push({ index, accepted: false, reason: (err as Error).message });
      }
    }
    return reply.status(202).send({ received: alerts.length, accepted: results.length, rejected, results });
  });

  app.post("/v1/incidents", async (request, reply) => {
    if (bearer(request) !== deps.config.apiBearerToken) return error(reply, 401, "UNAUTHORIZED", "invalid token", requestIdOf(request));
    const key = request.headers["idempotency-key"];
    if (typeof key !== "string" || key.length === 0) return error(reply, 400, "IDEMPOTENCY_KEY_REQUIRED", "Idempotency-Key header required", requestIdOf(request));
    const bodyHash = hash(JSON.stringify(request.body));
    const subject = "api";
    const existing = await deps.pool.query<{ body_hash: string; incident_id: string | null; run_id: string | null }>(
      "SELECT body_hash, incident_id, run_id FROM api_idempotency WHERE subject = $1 AND idempotency_key = $2",
      [subject, key],
    );
    if (existing.rows[0] !== undefined) {
      if (existing.rows[0].body_hash !== bodyHash) return error(reply, 409, "IDEMPOTENCY_CONFLICT", "same key with different body", requestIdOf(request));
      return reply.status(202).send({ incidentId: existing.rows[0].incident_id, runId: existing.rows[0].run_id, replayed: true });
    }
    const validated = validateIncidentInput(request.body);
    if (!validated.ok) return error(reply, 400, "INVALID_INPUT", JSON.stringify(validated.issues), requestIdOf(request));
    if (!deps.services.services.some((s) => s.id === validated.value.service)) {
      return error(reply, 400, "UNKNOWN_SERVICE", "service not registered", requestIdOf(request));
    }
    const result = await ingestIncident(deps.pool, validated.value, {
      method: "agent",
      modelConfig: { provider: deps.config.llm.provider, model: deps.config.llm.modelId || "unset" },
      configHash: "api",
      promptHash: "api",
      destinationId: deps.config.feishu.alertChatId,
    });
    await deps.pool.query(
      "INSERT INTO api_idempotency (subject, idempotency_key, body_hash, incident_id, run_id) VALUES ($1,$2,$3,$4,$5)",
      [subject, key, bodyHash, result.incidentId, result.runId],
    );
    return reply.status(202).send(result);
  });

  app.get("/v1/incidents/:id", async (request, reply) => {
    if (bearer(request) !== deps.config.apiBearerToken) return error(reply, 401, "UNAUTHORIZED", "invalid token", requestIdOf(request));
    const { id } = request.params as { id: string };
    const incident = await deps.pool.query(
      "SELECT id, source, environment, service, symptom, severity, external_status, starts_at, resolved_at, created_at FROM incidents WHERE id = $1",
      [id],
    );
    if (incident.rows[0] === undefined) return error(reply, 404, "NOT_FOUND", "incident not found", requestIdOf(request));
    const runs = await deps.pool.query(
      "SELECT id, sequence, status, attempt_count, created_at, started_at, finished_at, error_code FROM analysis_runs WHERE incident_id = $1 ORDER BY sequence",
      [id],
    );
    const notifications = await deps.pool.query(
      "SELECT id, run_id, kind, status, attempts, last_error FROM notification_outbox WHERE run_id = ANY($1::uuid[])",
      [runs.rows.map((r) => r.id)],
    );
    return reply.send({ incident: incident.rows[0], runs: runs.rows, notifications: notifications.rows });
  });

  app.get("/v1/runs/:id", async (request, reply) => {
    if (bearer(request) !== deps.config.apiBearerToken) return error(reply, 401, "UNAUTHORIZED", "invalid token", requestIdOf(request));
    const { id } = request.params as { id: string };
    const run = await deps.pool.query(
      "SELECT id, incident_id, sequence, status, attempt_count, created_at, started_at, deadline_at, finished_at, error_code, usage_json FROM analysis_runs WHERE id = $1",
      [id],
    );
    if (run.rows[0] === undefined) return error(reply, 404, "NOT_FOUND", "run not found", requestIdOf(request));
    const diagnosis = await deps.pool.query("SELECT payload FROM diagnoses WHERE run_id = $1", [id]);
    const tools = await deps.pool.query("SELECT name, status, duration_ms, error_code FROM tool_calls WHERE run_id = $1 ORDER BY created_at", [id]);
    const evidence = await deps.pool.query("SELECT id, kind, service, summary, collected_at FROM evidence WHERE run_id = $1 ORDER BY collected_at", [id]);
    return reply.send({ run: run.rows[0], diagnosis: diagnosis.rows[0]?.payload ?? null, toolCalls: tools.rows, evidence: evidence.rows });
  });

  app.get("/v1/runs/:id/events", async (request, reply) => {
    if (bearer(request) !== deps.config.apiBearerToken) return error(reply, 401, "UNAUTHORIZED", "invalid token", requestIdOf(request));
    const { id } = request.params as { id: string };
    const after = Number((request.query as { after?: string }).after ?? "0");
    const limit = Math.min(Number((request.query as { limit?: string }).limit ?? "200"), 200);
    const rows = await deps.pool.query(
      "SELECT seq, type, payload, created_at FROM run_events WHERE run_id = $1 AND seq > $2 ORDER BY seq LIMIT $3",
      [id, Number.isFinite(after) ? after : 0, limit],
    );
    return reply.send({ events: rows.rows, nextAfter: rows.rows.at(-1)?.seq ?? after });
  });

  app.get("/v1/evidence/:id", async (request, reply) => {
    if (bearer(request) !== deps.config.apiBearerToken) return error(reply, 401, "UNAUTHORIZED", "invalid token", requestIdOf(request));
    const { id } = request.params as { id: string };
    const row = await deps.pool.query(
      "SELECT id, run_id, tool, kind, service, observed_at, collected_at, temporal_scope, summary, facts, raw_ref, truncated FROM evidence WHERE id = $1",
      [id],
    );
    if (row.rows[0] === undefined) return error(reply, 404, "NOT_FOUND", "evidence not found", requestIdOf(request));
    return reply.send({ evidence: row.rows[0] });
  });

  app.post("/v1/runs/:id/cancel", async (request, reply) => {
    if (bearer(request) !== deps.config.apiBearerToken) return error(reply, 401, "UNAUTHORIZED", "invalid token", requestIdOf(request));
    const { id } = request.params as { id: string };
    const run = await deps.pool.query<{ status: string }>("SELECT status FROM analysis_runs WHERE id = $1", [id]);
    const status = run.rows[0]?.status;
    if (status === undefined) return error(reply, 404, "NOT_FOUND", "run not found", requestIdOf(request));
    if (status === "queued") {
      await deps.pool.query("UPDATE analysis_runs SET status = 'cancelled', finished_at = now() WHERE id = $1 AND status = 'queued'", [id]);
      return reply.status(202).send({ runId: id, status: "cancelled" });
    }
    if (status === "running") {
      await deps.pool.query("UPDATE analysis_runs SET cancel_requested_at = now() WHERE id = $1", [id]);
      return reply.status(202).send({ runId: id, status: "cancel_requested" });
    }
    return reply.status(202).send({ runId: id, status });
  });

  app.post("/v1/incidents/:id/followups", async (request, reply) => {
    if (bearer(request) !== deps.config.apiBearerToken) return error(reply, 401, "UNAUTHORIZED", "invalid token", requestIdOf(request));
    const { id } = request.params as { id: string };
    const body = request.body as { text?: string; window?: { start: string; end: string } };
    if (typeof body?.text !== "string" || body.text.length === 0 || body.text.length > 4000) {
      return error(reply, 400, "INVALID_INPUT", "text required (<=4000 chars)", requestIdOf(request));
    }
    const active = await deps.pool.query<{ id: string }>("SELECT id FROM analysis_runs WHERE incident_id = $1 AND status IN ('queued','running')", [id]);
    if (active.rows[0] !== undefined) return error(reply, 409, "ACTIVE_RUN", "incident already has an active run", requestIdOf(request));
    const incident = await deps.pool.query<{ service: string; symptom: string }>("SELECT service, symptom FROM incidents WHERE id = $1", [id]);
    if (incident.rows[0] === undefined) return error(reply, 404, "NOT_FOUND", "incident not found", requestIdOf(request));
    const seq = await deps.pool.query<{ next: number }>("SELECT COALESCE(MAX(sequence),0)+1 AS next FROM analysis_runs WHERE incident_id = $1", [id]);
    const window = body.window ?? { start: new Date(Date.now() - 15 * 60_000).toISOString(), end: new Date().toISOString() };
    const run = await deps.pool.query<{ id: string }>(
      `INSERT INTO analysis_runs (incident_id, sequence, reason, input_json, frozen_window, method, model_config, config_hash, prompt_hash, status)
       VALUES ($1,$2,'followup',$3,tstzrange($4::timestamptz,$5::timestamptz,'[)'),'agent',$6,'followup','followup','queued')
       RETURNING id`,
      [id, seq.rows[0]?.next ?? 1, JSON.stringify({ text: body.text, service: incident.rows[0].service }), window.start, window.end,
       JSON.stringify({ provider: deps.config.llm.provider, model: deps.config.llm.modelId || "unset" })],
    );
    return reply.status(202).send({ incidentId: id, runId: run.rows[0]?.id ?? null });
  });

  void incidentInputSchema;
  return app;
}

export { randomUUID };
