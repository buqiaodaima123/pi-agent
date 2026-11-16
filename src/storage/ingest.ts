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

    const incident = await client.query<{ id: string; external_status: string }>(
      `INSERT INTO incidents (incident_key, source, environment, service, symptom, severity, starts_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       ON CONFLICT (incident_key) DO UPDATE SET updated_at = now()
       RETURNING id, external_status`,
      [incidentKey(input), input.source, input.environment, input.service, input.symptom, input.severity, input.observedAt],
    );
    const incidentRow = incident.rows[0];
    if (incidentRow === undefined) throw new Error("incident upsert returned no row");

    if (status === "resolved") {
      await client.query(
        `UPDATE incidents SET external_status = 'resolved', resolved_at = now(), updated_at = now() WHERE id = $1`,
        [incidentRow.id],
      );
      return { incidentId: incidentRow.id, runId: null, deduped: true, deliveryCount, externalStatus: "resolved" as const };
    }

    // 迟到的 firing：事件已 resolved 时不重新打开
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

    if (!firstDelivery && status === "firing" && deliveryCount > 1) {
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
        status === "firing" ? "alert" : "manual",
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
