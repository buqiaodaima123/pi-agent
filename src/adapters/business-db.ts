import pg from "pg";

/**
 * 业务库只读适配：会话级 default_transaction_read_only + 短 statement_timeout。
 * 只允许预定义视图（schema/locks/connections）和白名单表。
 */
export interface BusinessDbView {
  readonly view: "schema" | "locks" | "connections";
  readonly table?: string;
}

export function createBusinessDbPool(connectionString: string): pg.Pool {
  return new pg.Pool({
    connectionString,
    max: 2,
    connectionTimeoutMillis: 3_000,
    idleTimeoutMillis: 10_000,
    options: "-c default_transaction_read_only=on -c statement_timeout=3000",
  });
}

export async function inspectDatabase(pool: pg.Pool, view: BusinessDbView, allowedTables: readonly string[]): Promise<{ rows: unknown[]; truncated: boolean }> {
  if (view.view === "schema") {
    const table = view.table ?? allowedTables[0];
    if (table === undefined || !allowedTables.includes(table)) {
      throw new Error("OUT_OF_SCOPE: 未授权的表：" + String(view.table));
    }
    const [schema, name] = table.split(".");
    const result = await pool.query<{ column_name: string; data_type: string; is_nullable: string }>(
      `SELECT column_name, data_type, is_nullable
         FROM information_schema.columns
        WHERE table_schema = $1 AND table_name = $2
        ORDER BY ordinal_position`,
      [schema, name],
    );
    return { rows: result.rows.slice(0, 50), truncated: result.rows.length > 50 };
  }
  if (view.view === "locks") {
    const tables = view.table === undefined ? allowedTables : allowedTables.filter((table) => table === view.table);
    if (tables.length === 0) throw new Error("OUT_OF_SCOPE: 没有授权的锁检查表");
    const result = await pool.query(
      `SELECT waiting.pid AS waiting_pid, blocker.pid AS blocking_pid,
              ns.nspname AS relation_schema, c.relname AS relation, waiting.locktype, waiting.mode,
              (EXTRACT(EPOCH FROM now() - waiting.waitstart) * 1000)::float8 AS waiting_ms,
              activity.state AS waiting_state, blocking_activity.state AS blocking_state,
              activity.wait_event_type AS wait_event_type,
              (EXTRACT(EPOCH FROM now() - activity.xact_start) * 1000)::float8 AS waiting_transaction_ms,
              (EXTRACT(EPOCH FROM now() - blocking_activity.xact_start) * 1000)::float8 AS blocking_transaction_ms,
              CASE WHEN activity.application_name ~ '^[a-z][a-z0-9-]{0,62}$' THEN activity.application_name END AS waiting_application,
              substring(upper(activity.query) FROM '^[[:space:]]*(SELECT|INSERT|UPDATE|DELETE|MERGE|LOCK|WITH)\\y') AS waiting_operation,
              substring(upper(blocking_activity.query) FROM '^[[:space:]]*(SELECT|INSERT|UPDATE|DELETE|MERGE|LOCK|WITH)\\y') AS blocking_operation,
              substring(activity.query FROM 'traceparent[^0-9a-f]{1,12}00-([0-9a-f]{32})-[0-9a-f]{16}-[0-9a-f]{2}') AS waiting_trace_id
         FROM pg_locks waiting
         CROSS JOIN LATERAL unnest(pg_blocking_pids(waiting.pid)) AS blocker(pid)
         JOIN pg_class c ON c.oid = waiting.relation
         JOIN pg_namespace ns ON ns.oid = c.relnamespace
         LEFT JOIN pg_stat_activity activity ON activity.pid = waiting.pid
         LEFT JOIN pg_stat_activity blocking_activity ON blocking_activity.pid = blocker.pid
        WHERE NOT waiting.granted
          AND waiting.database = (SELECT oid FROM pg_database WHERE datname = current_database())
          AND (ns.nspname || '.' || c.relname) = ANY($1::text[])
        ORDER BY waiting.waitstart NULLS LAST, waiting.pid, blocker.pid
        LIMIT 50`, [tables],
    );
    return { rows: result.rows, truncated: result.rows.length === 50 };
  }
  const result = await pool.query(
    `SELECT state, count(*)::int AS connections, max(now() - backend_start)::text AS longest
       FROM pg_stat_activity
      WHERE datname = current_database()
      GROUP BY state ORDER BY connections DESC LIMIT 20`,
  );
  return { rows: result.rows, truncated: false };
}
