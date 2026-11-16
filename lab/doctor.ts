import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, statfsSync } from "node:fs";
import { createConnection } from "node:net";
import { totalmem, freemem } from "node:os";
import { join, resolve } from "node:path";
import { createHash } from "node:crypto";
import { createPool } from "../src/storage/db.js";
import {
  ConfigError,
  describeCapabilities,
  loadAppConfig,
  loadBudgets,
  loadServices,
  loadTelemetryMapping,
  type AppConfig,
  type ServicesConfig,
  type TelemetryMapping,
} from "../src/config.js";

type CheckStatus = "ok" | "warn" | "fail" | "skipped";

interface CheckResult {
  readonly name: string;
  readonly status: CheckStatus;
  readonly detail: string;
}

const rootDir = resolve(process.argv[2] ?? process.cwd());

function loadDotEnvIfPresent(): boolean {
  const envPath = join(rootDir, ".env");
  if (!existsSync(envPath)) return false;
  try {
    process.loadEnvFile(envPath);
    return true;
  } catch {
    return false;
  }
}

function run(cmd: string, args: string[]): { ok: boolean; out: string } {
  const binary = process.platform === "win32" && cmd === "npm" ? "npm.cmd" : cmd;
  try {
    const out = execFileSync(binary, args, { encoding: "utf8", timeout: 15_000, stdio: ["ignore", "pipe", "pipe"], shell: false });
    return { ok: true, out: out.trim() };
  } catch (error) {
    const e = error as { stdout?: string; stderr?: string; message?: string };
    return { ok: false, out: (e.stderr ?? e.message ?? "").toString().trim() };
  }
}

function checkPort(port: number): Promise<CheckResult> {
  return new Promise((resolveCheck) => {
    const socket = createConnection({ host: "127.0.0.1", port, timeout: 800 });
    socket.once("connect", () => {
      socket.destroy();
      resolveCheck({ name: "port:" + port, status: "warn", detail: "已被占用" });
    });
    socket.once("timeout", () => {
      socket.destroy();
      resolveCheck({ name: "port:" + port, status: "ok", detail: "空闲" });
    });
    socket.once("error", () => {
      socket.destroy();
      resolveCheck({ name: "port:" + port, status: "ok", detail: "空闲" });
    });
  });
}

function compareNodeVersion(actual: string, minimum: string): boolean {
  const a = actual.replace(/^v/, "").split(".").map(Number);
  const b = minimum.split(".").map(Number);
  for (let i = 0; i < 3; i += 1) {
    const av = a[i] ?? 0;
    const bv = b[i] ?? 0;
    if (av > bv) return true;
    if (av < bv) return false;
  }
  return true;
}

function hashFile(path: string): string | null {
  if (!existsSync(path)) return null;
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

async function main(): Promise<void> {
  const results: CheckResult[] = [];
  const envLoaded = loadDotEnvIfPresent();
  results.push({ name: "env", status: "ok", detail: envLoaded ? "已加载 .env" : "未找到 .env（使用默认值/环境变量）" });

  const nodeVersion = process.version;
  results.push({
    name: "node",
    status: compareNodeVersion(nodeVersion, "22.19.0") ? "ok" : "fail",
    detail: nodeVersion + "（要求 >=22.19.0）",
  });

  const npmVersion = /npm\/([0-9.]+)/.exec(process.env["npm_config_user_agent"] ?? "")?.[1];
  results.push({
    name: "npm",
    status: npmVersion === undefined ? "warn" : "ok",
    detail: npmVersion ?? "无法从 npm_config_user_agent 解析（用 npm run 执行可解析）",
  });
  const git = run("git", ["--version"]);
  results.push({ name: "git", status: git.ok ? "ok" : "fail", detail: git.out });
  const docker = run("docker", ["--version"]);
  results.push({ name: "docker-cli", status: docker.ok ? "ok" : "fail", detail: docker.out });
  const compose = run("docker", ["compose", "version"]);
  results.push({ name: "docker-compose", status: compose.ok ? "ok" : "fail", detail: compose.out });

  const engine = run("docker", ["info", "--format", "{{.ServerVersion}}|{{.OSType}}|{{.NCPU}}"]);
  results.push({
    name: "docker-engine",
    status: engine.ok ? "ok" : "warn",
    detail: engine.ok ? engine.out : "未连接（G0 允许；G1 前必须启动 Docker Linux engine）",
  });

  const totalGb = totalmem() / 1024 ** 3;
  const freeGb = freemem() / 1024 ** 3;
  results.push({
    name: "memory",
    status: totalGb >= 8 ? "ok" : "warn",
    detail: "total=" + totalGb.toFixed(1) + "GB free=" + freeGb.toFixed(1) + "GB（Demo minimal 约需 3GB 可用）",
  });

  try {
    const stat = statfsSync(rootDir);
    const freeDiskGb = (stat.bavail * stat.bsize) / 1024 ** 3;
    results.push({
      name: "disk",
      status: freeDiskGb >= 30 ? "ok" : "warn",
      detail: "free=" + freeDiskGb.toFixed(1) + "GB（建议 >=30GB）",
    });
  } catch (error) {
    results.push({ name: "disk", status: "warn", detail: "statfs 失败：" + (error as Error).message });
  }

  for (const port of [3000, 5432, 8080, 9090, 16686, 9200, 4318]) {
    results.push(await checkPort(port));
  }

  let config: AppConfig | null = null;
  let services: ServicesConfig | null = null;
  let telemetry: TelemetryMapping | null = null;
  try {
    config = loadAppConfig();
    services = loadServices(rootDir);
    telemetry = loadTelemetryMapping(rootDir);
    loadBudgets(rootDir);
    results.push({ name: "config", status: "ok", detail: "services=" + services.services.length + " budgets=ok" });
  } catch (error) {
    const message = error instanceof ConfigError ? error.message : (error as Error).message;
    results.push({ name: "config", status: "fail", detail: message });
  }

  const lockPath = join(rootDir, "config/versions.lock.json");
  if (existsSync(lockPath)) {
    const lock = JSON.parse(readFileSync(lockPath, "utf8")) as { configHashes?: Record<string, string> };
    const drifted: string[] = [];
    for (const [rel, expected] of Object.entries(lock.configHashes ?? {})) {
      const actual = hashFile(join(rootDir, rel));
      if (actual !== expected) drifted.push(rel);
    }
    results.push({
      name: "versions-lock",
      status: drifted.length === 0 ? "ok" : "warn",
      detail: drifted.length === 0 ? "配置哈希一致" : "配置已变更需更新 lock：" + drifted.join(", "),
    });
  } else {
    results.push({ name: "versions-lock", status: "warn", detail: "缺少 config/versions.lock.json" });
  }

  const capabilities =
    config !== null && services !== null && telemetry !== null
      ? describeCapabilities(config, services, telemetry)
      : null;

  if (config !== null) {
    try {
      const pool = createPool({ connectionString: config.databaseUrl, maxConnections: 1, statementTimeoutMs: 1_000 });
      const ping = await Promise.race([
        pool.query("select 1 as ok"),
        new Promise<never>((_resolve, reject) => setTimeout(() => reject(new Error("timeout")), 2_000)),
      ]);
      await pool.end();
      results.push({ name: "database", status: ping.rowCount === 1 ? "ok" : "warn", detail: "可连接" });
    } catch (error) {
      results.push({
        name: "database",
        status: "warn",
        detail: "不可连接（G0/G2 允许）：" + (error as Error).message.slice(0, 120),
      });
    }
  } else {
    results.push({ name: "database", status: "skipped", detail: "配置无效，未检查" });
  }

  const failed = results.filter((r) => r.status === "fail");
  const warned = results.filter((r) => r.status === "warn");

  for (const r of results) {
    const mark = r.status === "ok" ? "[ok]  " : r.status === "warn" ? "[warn]" : "[FAIL]";
    console.log(mark + " " + r.name + ": " + r.detail);
  }
  console.log("");
  console.log("capabilities=" + JSON.stringify(capabilities));
  console.log("summary: ok=" + (results.length - failed.length - warned.length) + " warn=" + warned.length + " fail=" + failed.length);

  if (failed.length > 0) process.exitCode = 1;
}

await main();
