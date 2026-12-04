import type pg from "pg";

export interface OutboxItem {
  readonly id: string;
  readonly runId: string;
  readonly kind: "accepted" | "final";
  readonly destinationId: string;
  readonly payload: unknown;
  readonly attempts: number;
}

/**
 * §10.5 重试节奏：首次失败后按 1、5、15、60、180 秒（含 jitter），总计最多 6 次发送尝试。
 * attempts 表示发送尝试的序号，也用于隔离过期的发送者。
 */
export function nextAttemptDelaySeconds(attempts: number, schedule: readonly number[]): number {
  if (schedule.length === 0) return 0;
  const index = Math.min(Math.max(attempts, 1) - 1, schedule.length - 1);
  return schedule[index] ?? 0;
}

export function withJitter(seconds: number, jitterRatio: number, random: () => number = Math.random): number {
  const delta = seconds * jitterRatio;
  const jitter = (random() * 2 - 1) * delta;
  return Math.max(0, seconds + jitter);
}

export async function claimDueNotification(pool: pg.Pool, leaseSeconds: number, maxAttempts = 6): Promise<OutboxItem | null> {
  const result = await pool.query<{
    id: string;
    run_id: string;
    kind: "accepted" | "final";
    destination_id: string;
    payload: unknown;
    attempts: number;
  }>(
    `WITH exhausted AS (
       UPDATE notification_outbox SET status='failed', lease_until=NULL, last_error='SEND_ATTEMPTS_EXHAUSTED'
       WHERE status='sending' AND COALESCE(lease_until, '-infinity'::timestamptz) <= now() AND attempts >= $2
     ), candidate AS (
       SELECT id FROM notification_outbox
        WHERE attempts < $2 AND (
          (status = 'pending' AND next_attempt_at <= now())
          OR (status = 'sending' AND COALESCE(lease_until, '-infinity'::timestamptz) <= now())
        )
        ORDER BY next_attempt_at
        FOR UPDATE SKIP LOCKED
        LIMIT 1
     )
     UPDATE notification_outbox o
        SET status = 'sending',
            attempts = o.attempts + 1,
            lease_until = now() + ($1::text || ' seconds')::interval
       FROM candidate c
      WHERE o.id = c.id
     RETURNING o.id, o.run_id, o.kind, o.destination_id, o.payload, o.attempts`,
    [leaseSeconds, maxAttempts],
  );
  const row = result.rows[0];
  if (row === undefined) return null;
  return {
    id: row.id,
    runId: row.run_id,
    kind: row.kind,
    destinationId: row.destination_id,
    payload: row.payload,
    attempts: row.attempts,
  };
}

export async function markNotificationSent(pool: pg.Pool, item: Pick<OutboxItem, "id" | "attempts">, remoteMessageId: string | null): Promise<boolean> {
  const updated = await pool.query(
    `UPDATE notification_outbox
        SET status = CASE WHEN $2::text IS NULL THEN 'skipped' ELSE 'sent' END,
            remote_message_id = $2, lease_until = NULL, last_error = NULL
      WHERE id = $1 AND status = 'sending' AND attempts = $3`,
    [item.id, remoteMessageId, item.attempts],
  );
  return updated.rowCount === 1;
}

export interface FailureOptions {
  readonly id: string;
  readonly attempts: number;
  readonly error: string;
  readonly maxAttempts: number;
  readonly schedule: readonly number[];
  readonly jitterRatio: number;
  readonly permanent: boolean;
}

/** 通知失败只新增发送尝试，绝不触发模型重跑；永久错误直接 failed。 */
export async function markNotificationFailure(pool: pg.Pool, options: FailureOptions): Promise<"retry" | "failed" | "stale"> {
  const fatal = options.permanent || options.attempts >= options.maxAttempts;
  const delay = withJitter(nextAttemptDelaySeconds(options.attempts, options.schedule), options.jitterRatio);
  const updated = await pool.query(
    `UPDATE notification_outbox
        SET status = $5, lease_until = NULL, last_error = $2,
            next_attempt_at = now() + ($3::text || ' seconds')::interval
      WHERE id = $1 AND status = 'sending' AND attempts = $4`,
    [options.id, options.error.slice(0, 1000), String(Math.round(delay)), options.attempts, fatal ? "failed" : "pending"],
  );
  return updated.rowCount !== 1 ? "stale" : fatal ? "failed" : "retry";
}
