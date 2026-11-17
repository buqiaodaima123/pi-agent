import { execFileSync } from "node:child_process";
import pg from "pg";
import { loadAppConfig, loadServices } from "../src/config.js";

/** 为所有注册服务写入基线部署记录（来源：运行中容器的真实镜像 ID）。 */
try {
  process.loadEnvFile();
} catch {
  /* 使用进程环境变量 */
}

const config = loadAppConfig();
const services = loadServices(process.cwd());
const pool = new pg.Pool({ connectionString: config.databaseUrl, max: 1 });
const sha = "dedc0178918e260823323b8d95005a8cb924b007";

for (const service of services.services) {
  const container = "piops-demo-" + service.id + "-1";
  let imageId = "";
  try {
    imageId = execFileSync("docker", ["inspect", "--format", "{{.Image}}", container], { encoding: "utf8", timeout: 15_000 }).trim();
  } catch {
    console.log("[skip] " + service.id + "：容器不存在");
    continue;
  }
  const existing = await pool.query(
    "SELECT id FROM deployments WHERE service = $1 AND environment = 'lab' AND source_sha = $2 AND effective_to IS NULL LIMIT 1",
    [service.id, sha],
  );
  if (existing.rows.length > 0) {
    console.log("[skip] " + service.id + "：已有基线记录");
    continue;
  }
  await pool.query(
    `INSERT INTO deployments (environment, service, deployed_at, effective_from, repository, source_sha, dirty, build_context_hash, image_id, configuration_json)
     VALUES ('lab', $1, now(), now(), 'otel-demo', $2, false, 'baseline', $3, $4)`,
    [service.id, sha, imageId, JSON.stringify({ baseline: true, source: "seed" })],
  );
  console.log("[ok] " + service.id + " image=" + imageId.slice(0, 14));
}
await pool.end();
