import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

/**
 * 启动本项目隔离的 OTel Demo（project=piops-demo）。
 * - 固定 DEMO_VERSION=3.1.0（不用 latest 冒充版本身份）
 * - 只启动本项目需要且本机内存可承受的服务集合
 * - 不触碰用户已有的其他 compose 项目
 */
const rootDir = resolve(process.cwd());
const demoDir = join(rootDir, "vendor/opentelemetry-demo");
const composeDir = join(rootDir, "work/lab/compose");
const envFile = join(rootDir, "work/lab/demo.env");

const CORE_SERVICES = [
  "frontend-proxy",
  "frontend",
  "checkout",
  "payment",
  "product-catalog",
  "shipping",
  "quote",
  "cart",
  "currency",
  "email",
  "flagd",
  "valkey-cart",
  "load-generator",
  "otel-collector",
  "jaeger",
  "prometheus",
  "opensearch",
  "grafana",
];

function run(cmd: string, args: string[], options: { allowFail?: boolean } = {}): { ok: boolean; out: string } {
  try {
    const out = execFileSync(cmd, args, { cwd: rootDir, encoding: "utf8", timeout: 600_000, windowsHide: true });
    return { ok: true, out: out.trim() };
  } catch (error) {
    const e = error as { stdout?: Buffer | string; stderr?: Buffer | string; message?: string };
    const out = String(e.stdout ?? "") + String(e.stderr ?? e.message ?? "");
    if (options.allowFail === true) return { ok: false, out: out.trim() };
    throw new Error(cmd + " 失败：" + out.slice(0, 2000));
  }
}

function ensureEngine(): void {
  const info = run("docker", ["info", "--format", "{{.ServerVersion}}"], { allowFail: true });
  if (!info.ok) {
    console.error("Docker engine 未运行，先启动 Docker Desktop");
    process.exit(1);
  }
  console.log("docker engine " + info.out);
}

function writeDemoEnv(): void {
  const source = readFileSync(join(demoDir, ".env"), "utf8");
  // 本机 Docker Desktop 直连 Docker Hub 拉取会失败（content store 校验错误），
  // 仅对 Hub 镜像使用镜像站；ghcr/quay 保持原样并通过实测验证。
  const mirror = process.env["PIOPS_DOCKERHUB_MIRROR"] ?? "docker.m.daocloud.io";
  const overrides: Record<string, string> = {
    DEMO_VERSION: "3.1.0",
    IMAGE_VERSION: "3.1.0",
    LOCUST_USERS: process.env["PIOPS_LOCUST_USERS"] ?? "5",
    LOCUST_HEADLESS: "false",
    GRAFANA_IMAGE: mirror + "/grafana/grafana:13.1.0",
    POSTGRES_IMAGE: mirror + "/library/postgres:18.4",
  };
  const lines = source.split(/\r?\n/);
  const seen = new Set<string>();
  const out = lines.map((line) => {
    const match = /^([A-Z0-9_]+)=/.exec(line);
    if (match === null) return line;
    const key = match[1] as string;
    const value = overrides[key];
    if (value === undefined) return line;
    seen.add(key);
    return key + "=" + value;
  });
  for (const [key, value] of Object.entries(overrides)) {
    if (!seen.has(key)) out.push(key + "=" + value);
  }
  writeFileSync(envFile, out.join("\n") + "\n", "utf8");
  console.log("写入 " + envFile + "（DEMO_VERSION=3.1.0）");
}

function composeArgs(): string[] {
  const files = ["compose.piops.yaml", "compose.observability.piops.yaml", "piops.localhost.yaml"].map((f) => join(composeDir, f));
  for (const file of files) {
    if (!existsSync(file)) {
      console.error("缺少生成文件 " + file + "，先运行 npm run lab:prepare");
      process.exit(1);
    }
  }
  // --project-directory 指向 demo 源码根：compose 里的 build.context / 相对卷路径都以它为基准
  return [
    ...files.flatMap((f) => ["-f", f]),
    "--project-name",
    "piops-demo",
    "--project-directory",
    demoDir,
    "--env-file",
    envFile,
  ];
}

function main(): void {
  ensureEngine();
  writeDemoEnv();
  const profile = process.argv[2] ?? "core";
  const envServices = (process.env["PIOPS_SERVICES"] ?? "").split(",").map((s) => s.trim()).filter((s) => s !== "");
  const services = envServices.length > 0 ? envServices : profile === "full" ? [] : CORE_SERVICES;
  // --no-build：先用固定 tag 的预构建镜像把环境跑起来；参与代码诊断的服务稍后显式从源码构建
  const up = run("docker", ["compose", ...composeArgs(), "up", "-d", "--no-build", ...services], { allowFail: true });
  if (!up.ok) {
    console.error("compose up 失败：" + up.out.slice(0, 3000));
    process.exit(1);
  }
  console.log("已启动 " + (services.length === 0 ? "全部服务" : services.length + " 个服务") + "（project=piops-demo）");
  const ps = run("docker", ["compose", ...composeArgs(), "ps", "--format", "{{.Service}}|{{.State}}"], { allowFail: true });
  console.log(ps.out);
}

main();
