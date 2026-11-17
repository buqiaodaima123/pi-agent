import { execFileSync } from "node:child_process";
import pg from "pg";
import { loadAppConfig, loadServices } from "../src/config.js";

/**
 * 运行时观测采集（规格 §4.4 / §10.1）：独立进程写入 runtime_snapshots。
 * 模型不能调用；只读取 docker inspect 结果，并与部署登记比对镜像身份。
 */
try {
  process.loadEnvFile();
} catch {
  /* 使用进程环境变量 */
}

const config = loadAppConfig();
const services = loadServices(process.cwd());
const pool = new pg.Pool({ connectionString: config.databaseUrl, max: 1 });

interface Inspect {
  readonly state: string;
  readonly health: string | null;
  readonly imageId: string;
}

function inspect(container: string): Inspect | null {
  try {
    const out = execFileSync(
      "docker",
      ["inspect", "--format", "{{.State.Status}}|{{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}}|{{.Image}}", container],
      { encoding: "utf8", timeout: 15_000 },
    ).trim();
    const [state, health, imageId] = out.split("|");
    return { state: state ?? "unknown", health: health === "none" ? null : (health ?? null), imageId: imageId ?? "" };
  } catch {
    return null;
  }
}

let written = 0;
let mismatched = 0;
for (const service of services.services) {
  const container = "piops-demo-" + service.id + "-1";
  const snapshot = inspect(container);
  if (snapshot === null) {
    console.log("[skip] " + service.id + "：容器不存在（" + container + "）");
    continue;
  }
  await pool.query(
    `INSERT INTO runtime_snapshots (service, environment, observed_at, container_state, health, image_id, source)
     VALUES ($1, $2, now(), $3, $4, $5, 'docker-inspect')`,
    [service.id, service.environment, snapshot.state, snapshot.health, snapshot.imageId],
  );
  written += 1;

  const deployment = await pool.query<{ image_id: string; source_sha: string }>(
    "SELECT image_id, source_sha FROM deployments WHERE service = $1 AND environment = 'lab' AND effective_to IS NULL ORDER BY effective_from DESC LIMIT 1",
    [service.id],
  );
  const expected = deployment.rows[0];
  if (expected !== undefined && expected.image_id !== snapshot.imageId) {
    mismatched += 1;
    console.log("[mismatch] " + service.id + "：运行镜像 " + snapshot.imageId.slice(0, 12) + " ≠ 登记 " + expected.image_id.slice(0, 12) + "（sha " + expected.source_sha.slice(0, 8) + "）");
  } else {
    console.log("[ok] " + service.id + " state=" + snapshot.state + " health=" + (snapshot.health ?? "none"));
  }
}

console.log(JSON.stringify({ written, mismatched, services: services.services.length }, null, 2));
await pool.end();
if (mismatched > 0) process.exitCode = 2;
