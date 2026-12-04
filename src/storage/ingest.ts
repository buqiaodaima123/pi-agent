import type pg from "pg";
import { withTransaction } from "./db.js";
import { episodeKey, incidentKey, receiptKey, type IncidentInput } from "../domain/incident.js";
import { createHash } from "node:crypto";

export interface IngestOptions {
  readonly method: string;
  readonly modelConfig: Record<string, unknown>;
  readonly configHash: string;
  readonly promptHash: string;
  readonly destinationId: string | null;
  readonly relatedServices?: readonly string[];
}

export interface IngestResult {
  readonly incidentId: string;
  readonly runId: string | null;
  /** true 表示这次投递没有新建 run（重复告警或已 resolved） */
  readonly deduped: boolean;
  readonly deliveryCount: number;
  readonly externalStatus: "open" | "resolved";
}

function payloadHash(input: IncidentInput): string {
  return createHash("sha256").update(JSON.stringify(input)).digest("hex");
}

interface IncidentRow { id: string; external_status: "open" | "resolved" }

async function upsertIncident(client: pg.PoolClient, input: IncidentInput): Promise<IncidentRow> {
  const result = await client.query<IncidentRow>(
    `INSERT INTO incidents (incident_key, source, environment, service, symptom, severity, starts_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7)
     ON CONFLICT (incident_key) DO UPDATE SET updated_at = now()
     RETURNING id, external_status`,
    [incidentKey(input), input.source, input.environment, input.service, input.symptom, input.severity, input.externalAlert?.startsAt ?? input.observedAt],
  );
  if (result.rows[0] === undefined) throw new Error("incident upsert returned no row");
  return result.rows[0];
}

async function attachAlert(
  client: pg.PoolClient, input: IncidentInput, options: IngestOptions, alert: NonNullable<IncidentInput["externalAlert"]>,
): Promise<{ incident: IncidentRow; episodeClosed: boolean }> {
  const labels = input.labels as Record<string, unknown>;
  const receiver = typeof labels.receiver === "string" ? labels.receiver : "";
  const alertName = typeof labels.alertname === "string" ? labels.alertname : "";
  const groupKey = typeof labels.alertmanager_group === "string" ? labels.alertmanager_group : null;
  const key = episodeKey(input);
  await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [JSON.stringify([input.environment, receiver])]);
  const existing = await client.query<IncidentRow & { alert_status: string }>(
    `SELECT i.id, i.external_status, a.status AS alert_status
     FROM incident_alerts a JOIN incidents i ON i.id = a.incident_id WHERE a.episode_key = $1`, [key],
  );
  if (existing.rows[0]?.alert_status === "resolved" && alert.status === "firing") {
    return { incident: existing.rows[0], episodeClosed: true };
  }
  let incident: IncidentRow | undefined = existing.rows[0];
  if (incident === undefined && alert.status === "firing") {
    const candidates = await client.query<IncidentRow>(
      `SELECT i.id, i.external_status
       FROM incident_alerts a JOIN incidents i ON i.id = a.incident_id
       WHERE a.environment = $1 AND a.receiver = $2 AND a.service = ANY($3::text[])
         AND a.status = 'firing' AND i.external_status = 'open'
         AND a.starts_at BETWEEN $4::timestamptz - interval '5 minutes' AND $4::timestamptz + interval '5 minutes'
         AND i.starts_at BETWEEN $4::timestamptz - interval '5 minutes' AND $4::timestamptz + interval '5 minutes'
         AND (($5 <> '' AND a.alert_name = $5) OR ($6::text IS NOT NULL AND a.group_key = $6))
       ORDER BY (a.service = $7) DESC, abs(extract(epoch FROM a.starts_at - $4::timestamptz)), i.id
       LIMIT 1`,
      [input.environment, receiver, [input.service, ...(options.relatedServices ?? [])], alert.startsAt, alertName, groupKey, input.service],
    );
    incident = candidates.rows[0];
  }
  incident ??= await upsertIncident(client, input);
  await client.query(
    `INSERT INTO incident_alerts (episode_key, incident_id, environment, receiver, service, alert_name, group_key, starts_at, ends_at, status)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
     ON CONFLICT (episode_key) DO UPDATE SET status = EXCLUDED.status,
       ends_at = COALESCE(EXCLUDED.ends_at, incident_alerts.ends_at), updated_at = now()`,
    [key, incident.id, input.environment, receiver, input.service, alertName, groupKey, alert.startsAt,
      alert.status === "resolved" ? alert.endsAt ?? input.window.end : null, alert.status],
  );
  if (alert.status === "resolved") {
    const closed = await client.query(
      `UPDATE incidents SET external_status = 'resolved',
         resolved_at = COALESCE((SELECT max(ends_at) FROM incident_alerts WHERE incident_id = $1), $2),
         updated_at = now()
       WHERE id = $1 AND NOT EXISTS (SELECT 1 FROM incident_alerts WHERE incident_id = $1 AND status = 'firing')`,
      [incident.id, alert.endsAt ?? input.window.end],
    );
    if (closed.rowCount === 1) incident = { ...incident, external_status: "resolved" };
  } else if (input.severity === "critical") {
    await client.query("UPDATE incidents SET severity = 'critical', updated_at = now() WHERE id = $1", [incident.id]);
  }
  return { incident, episodeClosed: alert.status === "resolved" };
}

/**
 * §10.2：receipt、incident 与首个 run 在同一事务内创建，避免“已确认收到但没有任务”。
 * resolved 只更新外部状态，不创建新 run；迟到的 firing 不重新打开已 resolved 的 episode。
 */
export async function ingestIncident(pool: pg.Pool, input: IncidentInput, options: IngestOptions): Promise<IngestResult> {
  const status = input.externalAlert?.status ?? "firing";

  return withTransaction(pool, async (client) => {
    const receipt = await client.query<{ id: string; delivery_count: number }>(
      `INSERT INTO ingress_receipts (source, dedupe_key, episode_key, payload_hash)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (source, dedupe_key)
       DO UPDATE SET delivery_count = ingress_receipts.delivery_count + 1, last_seen_at = now()
       RETURNING id, delivery_count`,
      [input.source, receiptKey(input), episodeKey(input), payloadHash(input)],
    );
    const deliveryCount = receipt.rows[0]?.delivery_count ?? 1;
    const firstDelivery = deliveryCount === 1;

    const attached = input.source === "alertmanager" && input.externalAlert !== undefined
      ? await attachAlert(client, input, options, input.externalAlert)
      : { incident: await upsertIncident(client, input), episodeClosed: false };
    const incidentRow = attached.incident;
    if (attached.episodeClosed) {
      return { incidentId: incidentRow.id, runId: null, deduped: true, deliveryCount, externalStatus: incidentRow.external_status };
    }
    if (incidentRow.external_status === "resolved") {
      return { incidentId: incidentRow.id, runId: null, deduped: true, deliveryCount, externalStatus: "resolved" as const };
    }

    const active = await client.query<{ id: string }>(
      `SELECT id FROM analysis_runs WHERE incident_id = $1 AND status IN ('queued','running') LIMIT 1`,
      [incidentRow.id],
    );
    if (active.rows[0] !== undefined) {
      return { incidentId: incidentRow.id, runId: active.rows[0].id, deduped: true, deliveryCount, externalStatus: "open" as const };
    }

    if (!firstDelivery || input.source === "alertmanager") {
      // 同一 receipt 的重复投递：不新建 run
      const existing = await client.query<{ id: string }>(
        `SELECT id FROM analysis_runs WHERE incident_id = $1 ORDER BY sequence DESC LIMIT 1`,
        [incidentRow.id],
      );
      const existingId = existing.rows[0]?.id ?? null;
      if (existingId !== null) {
        return { incidentId: incidentRow.id, runId: existingId, deduped: true, deliveryCount, externalStatus: "open" as const };
      }
    }

    const sequence = await client.query<{ next: number }>(
      `SELECT COALESCE(MAX(sequence), 0) + 1 AS next FROM analysis_runs WHERE incident_id = $1`,
      [incidentRow.id],
    );
    const nextSequence = sequence.rows[0]?.next ?? 1;

    const run = await client.query<{ id: string }>(
      `INSERT INTO analysis_runs
         (incident_id, sequence, reason, input_json, frozen_window, method, model_config, config_hash, prompt_hash, status)
       VALUES ($1, $2, $3, $4, tstzrange($5::timestamptz, $6::timestamptz, '[)'), $7, $8, $9, $10, 'queued')
       ON CONFLICT DO NOTHING
       RETURNING id`,
      [
        incidentRow.id,
        nextSequence,
        input.source === "alertmanager" ? "alert" : input.source === "benchmark" ? "benchmark" : "manual",
        JSON.stringify(input),
        input.window.start,
        input.window.end,
        options.method,
        JSON.stringify(options.modelConfig),
        options.configHash,
        options.promptHash,
      ],
    );

    const runId = run.rows[0]?.id ?? null;
    if (runId === null) {
      // 部分唯一索引命中：已有 active run
      const activeAgain = await client.query<{ id: string }>(
        `SELECT id FROM analysis_runs WHERE incident_id = $1 AND status IN ('queued','running') LIMIT 1`,
        [incidentRow.id],
      );
      return {
        incidentId: incidentRow.id,
        runId: activeAgain.rows[0]?.id ?? null,
        deduped: true,
        deliveryCount,
        externalStatus: "open" as const,
      };
    }

    if (options.destinationId !== null) {
      await client.query(
        `INSERT INTO notification_outbox (run_id, kind, destination_id, payload, status)
         VALUES ($1, 'accepted', $2, $3, 'pending')
         ON CONFLICT (run_id, kind, destination_id) DO NOTHING`,
        [runId, options.destinationId, JSON.stringify({ runId, incidentId: incidentRow.id, acceptedAt: new Date().toISOString() })],
      );
    }

    return { incidentId: incidentRow.id, runId, deduped: false, deliveryCount, externalStatus: "open" as const };
  });
}
