import type pg from "pg";
import { createHash, randomUUID } from "node:crypto";
import type { Evidence, EvidenceKind, TemporalScope } from "../domain/evidence.js";
import { withTransaction } from "../storage/db.js";

export interface EvidenceDraft {
  readonly runId: string;
  readonly attemptId: string;
  readonly toolCallId: string;
  readonly tool: string;
  readonly kind: EvidenceKind;
  readonly service: string;
  readonly environment: string;
  readonly observedAt: string;
  readonly temporalScope: TemporalScope;
  readonly window?: { start: string; end: string };
  readonly source: { backend: string; queryHash: string; revision?: string };
  readonly summary: string;
  readonly facts: unknown;
  readonly truncated: boolean;
  readonly maxRunBytes?: number;
}

/** 证据 ID 由程序生成；模型只能引用已存在的 ID（规格 §6.3）。 */
export async function saveEvidence(pool: pg.Pool, draft: EvidenceDraft): Promise<Evidence> {
  const id = randomUUID();
  const facts = JSON.stringify(draft.facts);
  const contentHash = createHash("sha256").update(facts).digest("hex");
  const rawRef = "piops://evidence/" + id;
  await withTransaction(pool, async (client) => {
    const owner = await client.query(
      `SELECT 1 FROM analysis_runs r JOIN run_attempts a ON a.run_id = r.id AND a.lease_token = r.lease_token
       WHERE r.id = $1 AND a.id = $2 AND r.status = 'running' AND r.lease_until > now()
         AND r.cancel_requested_at IS NULL FOR UPDATE OF r`,
      [draft.runId, draft.attemptId],
    );
    if (owner.rowCount === 0) throw new Error("LEASE_LOST: 当前 Worker 已失去本轮取证权限");
    if (draft.maxRunBytes !== undefined) {
      const usage = await client.query<{ bytes: number }>(
        "SELECT COALESCE(sum(octet_length(facts::text) + octet_length(summary)), 0)::float8 AS bytes FROM evidence WHERE run_id = $1",
        [draft.runId],
      );
      if ((usage.rows[0]?.bytes ?? 0) + Buffer.byteLength(facts) + Buffer.byteLength(draft.summary) > draft.maxRunBytes) {
        throw new Error("BUDGET_EXCEEDED: 本轮证据保存额度已用完，请使用现有证据");
      }
    }
    await client.query(
      `INSERT INTO evidence
       (id, run_id, attempt_id, tool_call_id, tool, kind, service, environment, observed_at, temporal_scope,
        window_start, window_end, source_backend, query_hash, revision, summary, facts, raw_ref, content_hash, truncated, provider_tool_call_id)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21)`,
      [
        id, draft.runId, draft.attemptId, null, draft.tool, draft.kind, draft.service, draft.environment, draft.observedAt,
        draft.temporalScope, draft.window?.start ?? null, draft.window?.end ?? null, draft.source.backend,
        draft.source.queryHash, draft.source.revision ?? null, draft.summary, facts, rawRef, contentHash,
        draft.truncated, draft.toolCallId,
      ],
    );
  });
  return {
    id,
    runId: draft.runId,
    attemptId: draft.attemptId,
    toolCallId: draft.toolCallId,
    tool: draft.tool,
    kind: draft.kind,
    service: draft.service,
    environment: draft.environment,
    observedAt: draft.observedAt,
    collectedAt: new Date().toISOString(),
    temporalScope: draft.temporalScope,
    ...(draft.window === undefined ? {} : { window: draft.window }),
    source: draft.source,
    summary: draft.summary,
    facts: draft.facts,
    rawRef,
    contentHash,
    truncated: draft.truncated,
  };
}

export async function loadEvidence(pool: pg.Pool, runId: string, ids: readonly string[]): Promise<Evidence[]> {
  if (ids.length === 0) return [];
  const result = await pool.query<{
    id: string; run_id: string; attempt_id: string; tool: string; kind: EvidenceKind; service: string; environment: string;
    observed_at: string; collected_at: string; temporal_scope: TemporalScope; window_start: string | null; window_end: string | null;
    source_backend: string; query_hash: string; revision: string | null; summary: string; facts: unknown; raw_ref: string;
    content_hash: string; truncated: boolean; provider_tool_call_id: string | null;
  }>(
    `SELECT id, run_id, attempt_id, tool, kind, service, environment, observed_at, collected_at, temporal_scope,
            window_start, window_end, source_backend, query_hash, revision, summary, facts, raw_ref, content_hash, truncated, provider_tool_call_id
       FROM evidence WHERE run_id = $1 AND id = ANY($2::uuid[])`,
    [runId, ids],
  );
  return result.rows.map((row) => ({
    id: row.id, runId: row.run_id, attemptId: row.attempt_id, toolCallId: row.provider_tool_call_id ?? "", tool: row.tool, kind: row.kind,
    service: row.service, environment: row.environment, observedAt: row.observed_at, collectedAt: row.collected_at,
    temporalScope: row.temporal_scope,
    ...(row.window_start === null || row.window_end === null ? {} : { window: { start: row.window_start, end: row.window_end } }),
    source: { backend: row.source_backend, queryHash: row.query_hash, ...(row.revision === null ? {} : { revision: row.revision }) },
    summary: row.summary, facts: row.facts, rawRef: row.raw_ref, contentHash: row.content_hash, truncated: row.truncated,
  }));
}

export async function loadAllEvidence(pool: pg.Pool, runId: string): Promise<Evidence[]> {
  const rows = await pool.query<{ id: string }>("SELECT id FROM evidence WHERE run_id = $1", [runId]);
  return loadEvidence(pool, runId, rows.rows.map((r) => r.id));
}
