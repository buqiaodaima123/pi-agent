import type pg from "pg";

/** 部署登记只读查询：Agent 只能看到已登记的真实部署，不能自己推断版本。 */
export interface DeploymentRecord {
  readonly id: string;
  readonly service: string;
  readonly environment: string;
  readonly deployedAt: string;
  readonly effectiveFrom: string;
  readonly effectiveTo: string | null;
  readonly sourceSha: string;
  readonly dirty: boolean;
  readonly imageId: string;
  readonly configuration: Record<string, unknown>;
  readonly previousId: string | null;
}

export async function getDeploymentAt(pool: pg.Pool, service: string, atIso: string): Promise<DeploymentRecord | null> {
  const result = await pool.query<{
    id: string; service: string; environment: string; deployed_at: string; effective_from: string; effective_to: string | null;
    source_sha: string; dirty: boolean; image_id: string; configuration_json: Record<string, unknown>; previous_id: string | null;
  }>(
    `SELECT id, service, environment, deployed_at, effective_from, effective_to, source_sha, dirty, image_id, configuration_json, previous_id
       FROM deployments
      WHERE service = $1 AND environment = 'lab'
        AND effective_from <= $2::timestamptz
        AND (effective_to IS NULL OR effective_to > $2::timestamptz)
      ORDER BY effective_from DESC
      LIMIT 1`,
    [service, atIso],
  );
  const row = result.rows[0];
  if (row === undefined) return null;
  return {
    id: row.id,
    service: row.service,
    environment: row.environment,
    deployedAt: row.deployed_at,
    effectiveFrom: row.effective_from,
    effectiveTo: row.effective_to,
    sourceSha: row.source_sha,
    dirty: row.dirty,
    imageId: row.image_id,
    configuration: row.configuration_json,
    previousId: row.previous_id,
  };
}

export async function listRecentDeployments(pool: pg.Pool, service: string, limit = 5): Promise<DeploymentRecord[]> {
  const result = await pool.query<{
    id: string; service: string; environment: string; deployed_at: string; effective_from: string; effective_to: string | null;
    source_sha: string; dirty: boolean; image_id: string; configuration_json: Record<string, unknown>; previous_id: string | null;
  }>(
    `SELECT id, service, environment, deployed_at, effective_from, effective_to, source_sha, dirty, image_id, configuration_json, previous_id
       FROM deployments WHERE service = $1 AND environment = 'lab'
      ORDER BY effective_from DESC LIMIT $2`,
    [service, limit],
  );
  return result.rows.map((row) => ({
    id: row.id, service: row.service, environment: row.environment, deployedAt: row.deployed_at,
    effectiveFrom: row.effective_from, effectiveTo: row.effective_to, sourceSha: row.source_sha,
    dirty: row.dirty, imageId: row.image_id, configuration: row.configuration_json, previousId: row.previous_id,
  }));
}
