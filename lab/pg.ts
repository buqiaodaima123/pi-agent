import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

/**
 * 本地 PostgreSQL 管理（免安装二进制，放在 work/pg）。
 * 仅用于开发与集成测试；不参与生产部署，也不被 Agent 访问。
 */
const rootDir = resolve(process.cwd());
const pgRoot = join(rootDir, "work/pg");
const bin = join(pgRoot, "pgsql", "bin");
const dataDir = join(pgRoot, "data");
const logFile = join(pgRoot, "server.log");
const port = process.env["PIOPS_PG_PORT"] ?? "5432";
const superuser = "piops";
const password = "piops";

function run(exe: string, args: string[], options: { allowFail?: boolean; ignoreStdio?: boolean } = {}): { ok: boolean; out: string } {
  try {
    if (options.ignoreStdio === true) {
      execFileSync(join(bin, exe), args, { timeout: 120_000, windowsHide: true, stdio: "ignore" });
      return { ok: true, out: "" };
    }
    const out = execFileSync(join(bin, exe), args, { encoding: "utf8", timeout: 120_000, windowsHide: true });
    return { ok: true, out: out.trim() };
  } catch (error) {
    const e = error as { stdout?: Buffer | string; stderr?: Buffer | string; message?: string };
    const out = String(e.stderr ?? e.stdout ?? e.message ?? "");
    if (options.allowFail === true) return { ok: false, out };
    throw new Error(exe + " 失败：" + out);
  }
}

function assertInstalled(): void {
  if (!existsSync(join(bin, "pg_ctl.exe")) && !existsSync(join(bin, "pg_ctl"))) {
    console.error("未找到 PostgreSQL 二进制：" + bin + "（先运行 npm run pg:install）");
    process.exit(1);
  }
}

function status(): boolean {
  assertInstalled();
  const result = run("pg_ctl", ["-D", dataDir, "status"], { allowFail: true });
  return result.ok;
}

function init(): void {
  assertInstalled();
  if (existsSync(join(dataDir, "PG_VERSION"))) {
    console.log("数据目录已初始化：" + dataDir);
    return;
  }
  mkdirSync(pgRoot, { recursive: true });
  const pwFile = join(pgRoot, ".pw");
  writeFileSync(pwFile, password, "utf8");
  run("initdb", ["-D", dataDir, "-U", superuser, "-A", "scram-sha-256", "--pwfile=" + pwFile, "-E", "UTF8"]);
  console.log("initdb 完成：" + dataDir);
}

async function start(): Promise<void> {
  assertInstalled();
  if (status()) {
    console.log("PostgreSQL 已在运行（port " + port + "）");
    return;
  }
  run(
    "pg_ctl",
    [
      "-D",
      dataDir,
      "-l",
      logFile,
      "-o",
      "-p " + port + " -c listen_addresses=127.0.0.1 -c max_connections=50 -c shared_buffers=64MB",
      "start",
    ],
    { ignoreStdio: true },
  );
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    if (status()) {
      console.log("PostgreSQL 已启动（port " + port + "，log " + logFile + "）");
      return;
    }
    await sleep(500);
  }
  throw new Error("PostgreSQL 启动超时，查看日志：" + logFile);
}

async function stop(): Promise<void> {
  assertInstalled();
  if (!status()) {
    console.log("PostgreSQL 未运行");
    return;
  }
  run("pg_ctl", ["-D", dataDir, "-m", "fast", "stop"], { ignoreStdio: true });
  console.log("PostgreSQL 已停止");
}

function createDb(): void {
  assertInstalled();
  const exists = run("psql", ["-h", "127.0.0.1", "-p", port, "-U", superuser, "-d", "postgres", "-tAc", "SELECT 1 FROM pg_database WHERE datname='piops'"], { allowFail: true });
  if (exists.out.trim() === "1") {
    console.log("数据库 piops 已存在");
    return;
  }
  run("createdb", ["-h", "127.0.0.1", "-p", port, "-U", superuser, "piops"]);
  console.log("已创建数据库 piops");
}

function info(): void {
  const versionFile = join(dataDir, "PG_VERSION");
  const version = existsSync(versionFile) ? readFileSync(versionFile, "utf8").trim() : null;
  console.log(
    JSON.stringify(
      { bin, dataDir, running: existsSync(join(dataDir, "PG_VERSION")) ? status() : false, pgVersion: version, port, logFile },
      null,
      2,
    ),
  );
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolveSleep) => setTimeout(resolveSleep, ms));
}

const command = process.argv[2] ?? "info";
switch (command) {
  case "init":
    init();
    break;
  case "start":
    await start();
    break;
  case "stop":
    await stop();
    break;
  case "create-db":
    createDb();
    break;
  case "status":
    console.log(status() ? "running" : "stopped");
    break;
  case "info":
    info();
    break;
  default:
    console.error("用法：pg <init|start|stop|create-db|status|info>");
    process.exit(1);
}
