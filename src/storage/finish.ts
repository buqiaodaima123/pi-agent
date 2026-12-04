import type pg from "pg";
import { withTransaction } from "../storage/db.js";
import { LeaseLostError } from "../queue/claim.js";
import type { Diagnosis } from "../domain/diagnosis.js";

export interface FinishOptions {
  readonly runId: string;
  readonly leaseToken: string;
  readonly diagnosis: Diagnosis;
  readonly usage: Record<string, unknown>;
  readonly validationVersion: string;
}

export interface FinishResult {
  readonly completed: boolean;
  readonly outboxIds: readonly string[];
}

/**
 * §10.5：有效 diagnosis、completed 状态与 final outbox 必须同事务提交。
 * 校验 lease token、running 状态与取消标记，防止旧 Worker 覆盖新结果。
 */
export async function finishRun(pool: pg.Pool, options: FinishOptions): Promise<FinishResult> {
  return withTransaction(pool, async (client) => {
    const current = await client.query<{ status: string; lease_token: string | null; cancel_requested_at: string | null; incident_id: string }>(
      "SELECT status, lease_token, cancel_requested_at, incident_id FROM analysis_runs WHERE id = $1 FOR UPDATE",
      [options.runId],
    );
    const row = current.rows[0];
    if (row === undefined) throw new Error("run not found: " + options.runId);
    if (row.status !== "running" || row.lease_token !== options.leaseToken) {
      throw new LeaseLostError(options.runId);
    }
    if (row.cancel_requested_at !== null) {
      await client.query(
        `UPDATE analysis_runs SET status = 'cancelled', finished_at = now(), lease_token = NULL
          WHERE id = $1 AND lease_token = $2`,
        [options.runId, options.leaseToken],
      );
      return { completed: false, outboxIds: [] };
    }

    await client.query(
      `INSERT INTO diagnoses (run_id, schema_version, payload, validation_version)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (run_id) DO NOTHING`,
      [options.runId, options.diagnosis.schemaVersion, JSON.stringify(options.diagnosis), options.validationVersion],
    );

    const updated = await client.query(
      `UPDATE analysis_runs
          SET status = 'completed', finished_at = now(), lease_token = NULL, usage_json = $3
        WHERE id = $1 AND lease_token = $2 AND status = 'running'`,
      [options.runId, options.leaseToken, JSON.stringify(options.usage)],
    );
    if ((updated.rowCount ?? 0) !== 1) throw new LeaseLostError(options.runId);

    await client.query(
      `UPDATE run_attempts SET status = 'completed', finished_at = now()
        WHERE run_id = $1 AND lease_token = $2`,
      [options.runId, options.leaseToken],
    );

    if (options.usage["destinationId"] === null) return { completed: true, outboxIds: [] };
    const outbox = await client.query<{ id: string }>(
      `INSERT INTO notification_outbox (run_id, kind, destination_id, payload, status)
       VALUES ($1, 'final', $2, $3, 'pending')
       ON CONFLICT (run_id, kind, destination_id) DO UPDATE SET payload = EXCLUDED.payload
       RETURNING id`,
      [
        options.runId,
        String((options.usage["destinationId"] as string | undefined) ?? "default"),
        JSON.stringify({ runId: options.runId, diagnosis: options.diagnosis }),
      ],
    );

    return { completed: true, outboxIds: outbox.rows.map((item) => item.id) };
  });
}
