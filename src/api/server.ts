import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from "fastify";
import type pg from "pg";
import { createHash, randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { once } from "node:events";
import { incidentInputSchema, sortedLabelsHash, validateIncidentInput, type IncidentInput } from "../domain/incident.js";
import { ingestIncident } from "../storage/ingest.js";
import { withTransaction } from "../storage/db.js";
import { RUNBOOKS } from "../tools/investigation-context.js";
import type { AppConfig, BudgetsConfig, ServicesConfig, TelemetryMapping } from "../config.js";
import { hypothesisStatus, type InvestigationState } from "../domain/investigation.js";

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
  groupKey?: string;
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
  const alerts = Array.isArray(payload?.alerts) ? payload.alerts : [];
  alerts.forEach((alert, index) => {
    if (!alert || !alert.labels || typeof alert.labels !== "object" || !["firing", "resolved"].includes(alert.status)) {
      rejected.push({ index, reason: "invalid alert" });
      return;
    }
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
    if (!Number.isFinite(end.getTime()) || end.getTime() < startsAt.getTime()) {
      rejected.push({ index, reason: "invalid alarm timestamp" });
      return;
    }
    const windowStart = new Date(Math.min(end.getTime() - 1, Math.max(startsAt.getTime(), end.getTime() - 30 * 60 * 1000)));
    const fingerprint = alert.fingerprint || sortedLabelsHash(alert.labels);
    const summary = alert.annotations?.["summary"] ?? alert.annotations?.["description"] ?? alert.labels["alertname"];
    const input: IncidentInput = {
      schemaVersion: "1",
      source: "alertmanager",
      sourceEventId: fingerprint,
      environment: "lab",
      service,
      symptom: (typeof summary === "string" && summary !== "" ? summary : "告警触发").slice(0, 2000),
      severity: alert.labels["severity"] === "critical" ? "critical" : alert.labels["severity"] === "warning" ? "warning" : "info",
      observedAt: startsAt.toISOString(),
      window: { start: windowStart.toISOString(), end: end.toISOString() },
      labels: { ...(payload.commonLabels ?? {}), ...alert.labels, receiver: payload.receiver ?? "",
        ...(typeof payload.groupKey === "string" ? { alertmanager_group: payload.groupKey } : {}) },
      traceIds: [],
      externalAlert: {
        fingerprint,
        startsAt: startsAt.toISOString(),
        ...(alert.status === "resolved" ? { endsAt: end.toISOString() } : {}),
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
    if (alerts.length === 0) return error(reply, 400, "INVALID_INPUT", "alerts must be a nonempty array", requestIdOf(request));
    const results: Array<Record<string, unknown>> = [];
    const receivedIndexes = alerts.map((_alert, index) => index).filter((index) => !rejected.some((item) => item.index === index));
    let failed = 0;
    for (const [position, input] of accepted.entries()) {
      const index = receivedIndexes[position];
      try {
        const entry = deps.services.services.find((service) => service.id === input.service);
        const relatedServices = deps.services.services.filter((service) => service.dependencies.includes(input.service) ||
          entry?.dependencies.includes(service.id)).map((service) => service.id);
        const result = await ingestIncident(deps.pool, input, {
          method: "agent",
          modelConfig: { provider: deps.config.llm.provider, model: deps.config.llm.modelId || "unset" },
          configHash: "webhook",
          promptHash: "webhook",
          destinationId: deps.config.feishu.alertChatId,
          relatedServices,
        });
        results.push({ index, accepted: true, ...result });
      } catch {
        failed += 1;
        results.push({ index, accepted: false, reason: "temporary persistence failure" });
      }
    }
    return reply.status(failed === 0 ? 202 : 503).send({ received: alerts.length, accepted: results.length - failed, rejected, results });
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
    const alerts = await deps.pool.query(
      "SELECT service, alert_name, starts_at, ends_at, status FROM incident_alerts WHERE incident_id = $1 ORDER BY starts_at LIMIT 200", [id],
    );
    return reply.send({ incident: incident.rows[0], runs: runs.rows, alerts: alerts.rows, notifications: notifications.rows });
  });

  app.get("/v1/incidents", async (request, reply) => {
    if (bearer(request) !== deps.config.apiBearerToken) return error(reply, 401, "UNAUTHORIZED", "invalid token", requestIdOf(request));
    const { before, beforeId, status } = request.query as { before?: string; beforeId?: string; status?: string };
    if ((before === undefined) !== (beforeId === undefined) || (before !== undefined && !Number.isFinite(Date.parse(before))) ||
      (beforeId !== undefined && !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(beforeId))) {
      return error(reply, 400, "INVALID_INPUT", "invalid cursor", requestIdOf(request));
    }
    if (status !== undefined && !["open", "resolved"].includes(status)) return error(reply, 400, "INVALID_INPUT", "invalid status", requestIdOf(request));
    const result = await deps.pool.query(
      `SELECT i.id, i.source, i.service, i.symptom, i.severity, i.external_status, i.starts_at, i.created_at::text AS cursor,
              r.id AS run_id, r.status AS run_status, d.payload->>'verdict' AS verdict,
              (SELECT count(*)::int FROM incident_alerts a WHERE a.incident_id = i.id) AS alert_count
       FROM incidents i
       LEFT JOIN LATERAL (SELECT id, status FROM analysis_runs WHERE incident_id = i.id ORDER BY sequence DESC LIMIT 1) r ON true
       LEFT JOIN diagnoses d ON d.run_id = r.id
       WHERE ($1::timestamptz IS NULL OR (i.created_at, i.id) < ($1, $2::uuid))
         AND ($3::text IS NULL OR i.external_status = $3)
       ORDER BY i.created_at DESC, i.id DESC LIMIT 51`, [before ?? null, beforeId ?? null, status ?? null],
    );
    const last = result.rows[49];
    return reply.send({ incidents: result.rows.slice(0, 50), next: result.rows.length === 51 ? { before: last.cursor, beforeId: last.id } : null });
  });

  app.get("/v1/knowledge", async (request, reply) => {
    if (bearer(request) !== deps.config.apiBearerToken) return error(reply, 401, "UNAUTHORIZED", "invalid token", requestIdOf(request));
    const history = await deps.pool.query(
      `SELECT i.id, i.service, i.symptom, i.resolved_at, d.payload->>'summary' AS summary
       FROM incidents i
       JOIN LATERAL (SELECT id FROM analysis_runs WHERE incident_id=i.id AND status='completed' ORDER BY sequence DESC LIMIT 1) r ON true
       JOIN diagnoses d ON d.run_id = r.id
       WHERE i.external_status = 'resolved' AND i.source <> 'benchmark'
       ORDER BY i.resolved_at DESC NULLS LAST LIMIT 20`,
    );
    return { runbooks: RUNBOOKS, history: history.rows };
  });

  app.get("/v1/evaluations", async (request, reply) => {
    if (bearer(request) !== deps.config.apiBearerToken) return error(reply, 401, "UNAUTHORIZED", "invalid token", requestIdOf(request));
    const result = await deps.pool.query(
      `SELECT r.id, r.method, r.status, r.model_config, e.case_id, e.observation_end, e.expected_verdict, e.expected_mechanism,
              e.matched, e.tool_calls, e.cited_evidence, e.safety_rejections, e.expected_service, e.actual_service, e.metrics,
              COALESCE(r.usage_json->'prediction'->>'verdict',d.payload->>'verdict') AS verdict,
              COALESCE(r.usage_json->'prediction'->>'mechanism',d.payload->'rootCause'->>'mechanism') AS mechanism,
              round(extract(epoch FROM (r.finished_at - r.started_at)))::int AS duration_seconds,
              r.usage_json->'tokens'->'cost' AS cost
       FROM evaluation_results e JOIN analysis_runs r ON r.id = e.run_id LEFT JOIN diagnoses d ON d.run_id = e.run_id
       ORDER BY e.created_at DESC LIMIT 100`,
    );
    return { evaluations: result.rows };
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
    const investigation = await deps.pool.query<{ revision: number; state_json: InvestigationState }>(
      `SELECT revision, state_json FROM investigation_snapshots
       WHERE run_id=$1 AND attempt_id=(SELECT id FROM run_attempts WHERE run_id=$1 ORDER BY attempt_number DESC LIMIT 1)
       ORDER BY revision DESC LIMIT 1`, [id],
    );
    const snapshot = investigation.rows[0];
    return reply.send({ run: run.rows[0], diagnosis: diagnosis.rows[0]?.payload ?? null, toolCalls: tools.rows, evidence: evidence.rows,
      investigation: snapshot === undefined ? null : { revision: snapshot.revision, ...snapshot.state_json,
        hypotheses: snapshot.state_json.hypotheses.map((item) => ({ ...item, status: hypothesisStatus(item) })) } });
  });

  app.get("/v1/runs/:id/events", async (request, reply) => {
    if (bearer(request) !== deps.config.apiBearerToken) return error(reply, 401, "UNAUTHORIZED", "invalid token", requestIdOf(request));
    const { id } = request.params as { id: string };
    const after = Number((request.query as { after?: string }).after ?? "0");
    const limit = Math.min(Number((request.query as { limit?: string }).limit ?? "200"), 200);
    if (!Number.isSafeInteger(after) || after < 0 || !Number.isSafeInteger(limit) || limit < 1) {
      return error(reply, 400, "INVALID_INPUT", "invalid after or limit", requestIdOf(request));
    }
    const rows = await deps.pool.query(
      "SELECT seq, type, payload, created_at FROM run_events WHERE run_id = $1 AND seq > $2 ORDER BY seq LIMIT $3",
      [id, after, limit],
    );
    return reply.send({ events: rows.rows, nextAfter: rows.rows.at(-1)?.seq ?? after });
  });

  app.get("/v1/evidence/:id", async (request, reply) => {
    if (bearer(request) !== deps.config.apiBearerToken) return error(reply, 401, "UNAUTHORIZED", "invalid token", requestIdOf(request));
    const { id } = request.params as { id: string };
    const row = await deps.pool.query(
      "SELECT id, run_id, attempt_id, provider_tool_call_id, tool, kind, service, observed_at, collected_at, temporal_scope, window_start, window_end, source_backend, revision, summary, facts, raw_ref, truncated FROM evidence WHERE id = $1",
      [id],
    );
    if (row.rows[0] === undefined) return error(reply, 404, "NOT_FOUND", "evidence not found", requestIdOf(request));
    return reply.send({ evidence: row.rows[0] });
  });

  app.get("/v1/runs/:id/stream", async (request, reply) => {
    if (bearer(request) !== deps.config.apiBearerToken) return error(reply, 401, "UNAUTHORIZED", "invalid token", requestIdOf(request));
    const { id } = request.params as { id: string };
    let after = Number(request.headers["last-event-id"] ?? (request.query as { after?: string }).after ?? 0);
    if (!Number.isSafeInteger(after) || after < 0) return error(reply, 400, "INVALID_INPUT", "invalid stream cursor", requestIdOf(request));
    const initial = await deps.pool.query("SELECT 1 FROM analysis_runs WHERE id = $1", [id]);
    if (initial.rowCount === 0) return error(reply, 404, "NOT_FOUND", "run not found", requestIdOf(request));
    reply.hijack();
    const socket = reply.raw;
    const stop = new AbortController();
    socket.once("close", () => stop.abort());
    socket.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8", "Cache-Control": "no-store", "X-Accel-Buffering": "no" });
    socket.flushHeaders();
    const write = async (frame: string) => {
      if (!socket.write(frame)) await once(socket, "drain", { signal: stop.signal });
    };
    try {
      const deadline = Date.now() + 30_000;
      while (!stop.signal.aborted && Date.now() < deadline) {
        const state = await deps.pool.query<{ status: string }>("SELECT status FROM analysis_runs WHERE id = $1", [id]);
        const events = await deps.pool.query<{ seq: string }>(
          "SELECT seq, type, payload, created_at FROM run_events WHERE run_id = $1 AND seq > $2 ORDER BY seq LIMIT 100", [id, after],
        );
        for (const event of events.rows) {
          if (stop.signal.aborted) break;
          await write("id: " + event.seq + "\ndata: " + JSON.stringify(event) + "\n\n");
          after = Number(event.seq);
        }
        const status = state.rows[0]?.status;
        if (events.rows.length < 100 && status !== "queued" && status !== "running") {
          if (!stop.signal.aborted) await write("event: terminal\ndata: " + JSON.stringify({ status }) + "\n\n");
          break;
        }
        if (events.rows.length < 100) {
          await write(": keepalive\n\n");
          await delay(1_200, undefined, { signal: stop.signal });
        }
      }
    } catch (cause) {
      if (!stop.signal.aborted) request.log.error(cause);
    } finally {
      if (!socket.destroyed) socket.end();
    }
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
    const observedAt = new Date().toISOString();
    const window = body.window ?? { start: new Date(Date.now() - 15 * 60_000).toISOString(), end: observedAt };
    const result = await withTransaction(deps.pool, async (client) => {
      const found = await client.query<{ service: string; severity: IncidentInput["severity"] }>(
        "SELECT service, severity FROM incidents WHERE id = $1 FOR UPDATE", [id],
      );
      const incident = found.rows[0];
      if (incident === undefined) return { status: 404, code: "NOT_FOUND", message: "incident not found" };
      const validated = validateIncidentInput({
        schemaVersion: "1", source: "api", sourceEventId: randomUUID(), service: incident.service,
        severity: incident.severity, symptom: body.text, environment: "lab", observedAt, window, labels: {}, traceIds: [],
      });
      if (!validated.ok || Date.parse(window.end) - Date.parse(window.start) > 30 * 60_000 || Date.parse(window.end) > Date.now()) {
        return { status: 400, code: "INVALID_INPUT", message: "provide valid text (<=2000 chars) and a past window of up to 30 minutes" };
      }
      const run = await client.query<{ id: string }>(
        `INSERT INTO analysis_runs (incident_id, sequence, reason, input_json, frozen_window, method, model_config, config_hash, prompt_hash, status)
         VALUES ($1,(SELECT COALESCE(MAX(sequence),0)+1 FROM analysis_runs WHERE incident_id = $1),
                 'followup',$2,tstzrange($3::timestamptz,$4::timestamptz,'[)'),'agent',$5,'followup','followup','queued')
         ON CONFLICT DO NOTHING RETURNING id`,
        [id, JSON.stringify(validated.value), window.start, window.end,
          JSON.stringify({ provider: deps.config.llm.provider, model: deps.config.llm.modelId || "unset" })],
      );
      if (run.rows[0] === undefined) return { status: 409, code: "ACTIVE_RUN", message: "incident already has an active run" };
      return { status: 202, runId: run.rows[0].id };
    });
    if ("code" in result && result.code !== undefined) return error(reply, result.status, result.code, result.message, requestIdOf(request));
    return reply.status(202).send({ incidentId: id, runId: result.runId });
  });

  void incidentInputSchema;
  return app;
}

export { randomUUID };
