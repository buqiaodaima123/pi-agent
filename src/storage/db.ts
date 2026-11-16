import pg from "pg";

export interface DbOptions {
  readonly connectionString: string;
  readonly maxConnections?: number;
  readonly statementTimeoutMs?: number;
  readonly applicationName?: string;
}

/** 只读与调度共用连接池；事务边界由调用方负责（§10.3：不在数据库事务中等待 LLM）。 */
export function createPool(options: DbOptions): pg.Pool {
  const pool = new pg.Pool({
    connectionString: options.connectionString,
    max: options.maxConnections ?? 10,
    application_name: options.applicationName ?? "piops-agent",
    connectionTimeoutMillis: 5_000,
    idleTimeoutMillis: 30_000,
  });
  const statementTimeout = options.statementTimeoutMs ?? 5_000;
  pool.on("connect", (client) => {
    void client.query("SET statement_timeout = " + statementTimeout);
  });
  return pool;
}

export async function withTransaction<T>(pool: pg.Pool, fn: (client: pg.PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const result = await fn(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}
