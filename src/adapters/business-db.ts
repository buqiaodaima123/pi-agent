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
    const result = await pool.query(
      `SELECT waiting.pid AS waiting_pid, blocking.pid AS blocking_pid,
              c.relname AS relation, waiting.locktype, waiting.mode,
              now() - waiting.query_start AS waiting_duration
         FROM pg_locks waiting
         JOIN pg_locks blocking
           ON waiting.locktype = blocking.locktype
          AND waiting.relation = blocking.relation
          AND waiting.pid <> blocking.pid
         LEFT JOIN pg_class c ON c.oid = waiting.relation
        WHERE NOT waiting.granted
        LIMIT 50`,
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
