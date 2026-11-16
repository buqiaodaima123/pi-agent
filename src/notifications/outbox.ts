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
 * attempts 表示“已经失败过的次数”。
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

export async function claimDueNotification(pool: pg.Pool, leaseSeconds: number): Promise<OutboxItem | null> {
  const result = await pool.query<{
    id: string;
    run_id: string;
    kind: "accepted" | "final";
    destination_id: string;
    payload: unknown;
    attempts: number;
  }>(
    `WITH candidate AS (
       SELECT id FROM notification_outbox
        WHERE status = 'pending' AND next_attempt_at <= now()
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
    [leaseSeconds],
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

export async function markNotificationSent(pool: pg.Pool, id: string, remoteMessageId: string): Promise<void> {
  await pool.query(
    `UPDATE notification_outbox
        SET status = 'sent', remote_message_id = $2, lease_until = NULL, last_error = NULL
      WHERE id = $1`,
    [id, remoteMessageId],
  );
}

export interface FailureOptions {
  readonly id: string;
  readonly error: string;
  readonly maxAttempts: number;
  readonly schedule: readonly number[];
  readonly jitterRatio: number;
  readonly permanent: boolean;
}

/** 通知失败只新增发送尝试，绝不触发模型重跑；永久错误直接 failed。 */
export async function markNotificationFailure(pool: pg.Pool, options: FailureOptions): Promise<"retry" | "failed"> {
  const current = await pool.query<{ attempts: number }>(
    "SELECT attempts FROM notification_outbox WHERE id = $1",
    [options.id],
  );
  const attempts = current.rows[0]?.attempts ?? options.maxAttempts;
  if (options.permanent || attempts >= options.maxAttempts) {
    await pool.query(
      `UPDATE notification_outbox SET status = 'failed', lease_until = NULL, last_error = $2 WHERE id = $1`,
      [options.id, options.error.slice(0, 1000)],
    );
    return "failed";
  }
  const delay = withJitter(nextAttemptDelaySeconds(attempts, options.schedule), options.jitterRatio);
  await pool.query(
    `UPDATE notification_outbox
        SET status = 'pending', lease_until = NULL, last_error = $2,
            next_attempt_at = now() + ($3::text || ' seconds')::interval
      WHERE id = $1`,
    [options.id, options.error.slice(0, 1000), String(Math.round(delay))],
  );
  return "retry";
}
