import { afterAll, beforeAll, describe, expect, it } from "vitest";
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
    await pool.query("TRUNCATE notification_outbox, diagnoses, evidence, tool_calls, run_events, run_attempts, analysis_runs, incidents, ingress_receipts CASCADE");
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
      await markNotificationSent(pool, claimed.id, "om_123");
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
