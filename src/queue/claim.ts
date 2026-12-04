import type pg from "pg";
import { withTransaction } from "../storage/db.js";

export interface ClaimOptions {
  readonly workerId: string;
  readonly leaseSeconds: number;
  readonly deadlineSeconds: number;
  readonly maxAttempts: number;
  readonly runId?: string;
  readonly excludeBenchmark?: boolean;
}

export interface ClaimedRun {
  readonly runId: string;
  readonly incidentId: string;
  readonly attemptId: string;
  readonly attemptNumber: number;
  readonly leaseToken: string;
  readonly deadlineAt: string;
  readonly reason: string;
  readonly inputJson: unknown;
}

/**
 * §10.3 领取算法：
 * 1) 先把超过 deadline 或 attempt 上限的遗留任务转终态；
 * 2) 短事务内按 created_at 选 queued 或 lease 过期的 running，FOR UPDATE SKIP LOCKED LIMIT 1；
 * 3) 更新 status/attempt_count/lease_token/lease_until，只在 started_at 为空时设置 started_at/deadline_at；
 * 4) 插入 attempt 后提交。
 */
export async function reapStaleRuns(
  pool: pg.Pool,
  options: { readonly maxAttempts: number },
): Promise<{ timedOut: number; exhausted: number }> {
  const timedOut = await pool.query(
    `UPDATE analysis_runs
        SET status = 'timed_out', finished_at = now(), lease_token = NULL, error_code = 'DEADLINE_EXCEEDED'
      WHERE status IN ('queued','running') AND deadline_at IS NOT NULL AND deadline_at < now()`,
  );
  const exhausted = await pool.query(
    `UPDATE analysis_runs
        SET status = 'failed', finished_at = now(), lease_token = NULL, error_code = 'ATTEMPTS_EXHAUSTED'
      WHERE status = 'running' AND attempt_count >= $1 AND (lease_until IS NULL OR lease_until < now())`,
    [options.maxAttempts],
  );
  return { timedOut: timedOut.rowCount ?? 0, exhausted: exhausted.rowCount ?? 0 };
}

export async function claimNextRun(pool: pg.Pool, options: ClaimOptions): Promise<ClaimedRun | null> {
  return withTransaction(pool, async (client) => {
    const claimed = await client.query<{
      id: string;
      incident_id: string;
      attempt_count: number;
      lease_token: string;
      deadline_at: string;
      reason: string;
      input_json: unknown;
    }>(
      `WITH candidate AS (
         SELECT id FROM analysis_runs
          WHERE (status = 'queued' OR (status = 'running' AND (lease_until IS NULL OR lease_until < now())))
            AND attempt_count < $3 AND (deadline_at IS NULL OR deadline_at > now())
            AND ($4::uuid IS NULL OR id = $4)
            AND (NOT $5::boolean OR input_json->>'source' IS DISTINCT FROM 'benchmark')
          ORDER BY created_at
          FOR UPDATE SKIP LOCKED
          LIMIT 1
       )
       UPDATE analysis_runs r
          SET status = 'running',
              attempt_count = r.attempt_count + 1,
              lease_token = gen_random_uuid(),
              lease_until = now() + ($1::text || ' seconds')::interval,
              started_at = COALESCE(r.started_at, now()),
              deadline_at = COALESCE(r.deadline_at, now() + ($2::text || ' seconds')::interval)
         FROM candidate c
        WHERE r.id = c.id AND r.attempt_count < $3
       RETURNING r.id, r.incident_id, r.attempt_count, r.lease_token, r.deadline_at, r.reason, r.input_json`,
      [options.leaseSeconds, options.deadlineSeconds, options.maxAttempts, options.runId ?? null, options.excludeBenchmark ?? false],
    );
    const row = claimed.rows[0];
    if (row === undefined) return null;

    const attempt = await client.query<{ id: string }>(
      `INSERT INTO run_attempts (run_id, attempt_number, worker_id, lease_token, status)
       VALUES ($1, $2, $3, $4, 'running')
       RETURNING id`,
      [row.id, row.attempt_count, options.workerId, row.lease_token],
    );
    const attemptRow = attempt.rows[0];
    if (attemptRow === undefined) throw new Error("run_attempts insert returned no row");

    return {
      runId: row.id,
      incidentId: row.incident_id,
      attemptId: attemptRow.id,
      attemptNumber: row.attempt_count,
      leaseToken: row.lease_token,
      deadlineAt: row.deadline_at,
      reason: row.reason,
      inputJson: row.input_json,
    };
  });
}

/** heartbeat 与终态 UPDATE 都带 token 校验；0 行受影响说明 lease 已被回收。 */
export async function heartbeat(pool: pg.Pool, runId: string, leaseToken: string, leaseSeconds: number): Promise<boolean> {
  const result = await pool.query(
    `UPDATE analysis_runs
        SET lease_until = now() + ($3::text || ' seconds')::interval
      WHERE id = $1 AND lease_token = $2 AND status = 'running'`,
    [runId, leaseToken, leaseSeconds],
  );
  return (result.rowCount ?? 0) === 1;
}

export async function isCancelRequested(pool: pg.Pool, runId: string): Promise<boolean> {
  const result = await pool.query<{ cancel_requested_at: string | null }>(
    "SELECT cancel_requested_at FROM analysis_runs WHERE id = $1",
    [runId],
  );
  return result.rows[0]?.cancel_requested_at !== null && result.rows[0]?.cancel_requested_at !== undefined;
}

export class LeaseLostError extends Error {
  constructor(runId: string) {
    super("lease lost for run " + runId + "（可能已被回收或有更新的 attempt）");
    this.name = "LeaseLostError";
  }
}
