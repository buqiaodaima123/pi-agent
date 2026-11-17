import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

const rootDir = resolve(process.argv[2] ?? process.cwd());
const demoDir = join(rootDir, "vendor/opentelemetry-demo");
const outDir = join(rootDir, "work/lab/compose");
const lock = JSON.parse(readFileSync(join(rootDir, "config/versions.lock.json"), "utf8")) as {
  demo: { commit: string; tag: string };
};

function git(args: string[], cwd: string): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", timeout: 20_000 }).trim();
}

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

if (!existsSync(join(demoDir, ".git"))) {
  console.error("准备失败：vendor/opentelemetry-demo 不存在，请先 git clone --branch " + lock.demo.tag);
  process.exit(1);
}
const head = git(["rev-parse", "HEAD"], demoDir);
if (head !== lock.demo.commit) {
  console.error("准备失败：Demo HEAD " + head + " 与锁定 commit " + lock.demo.commit + " 不一致");
  process.exit(1);
}

mkdirSync(outDir, { recursive: true });

const COMPOSE_FILES = ["compose.yaml", "compose.observability.yaml"];
const generated: string[] = [];

for (const file of COMPOSE_FILES) {
  const source = readFileSync(join(demoDir, file), "utf8");
  // 规格 3.3.4：移除固定 container_name；规格 16.7：发布端口只绑 localhost。
  // compose 的 ports 是序列合并，用 override 追加会重复发布，因此在生成阶段改写。
  const stripped = source
    .split(/\r?\n/)
    .filter((line) => !/^\s*container_name:/.test(line))
    .join("\n")
    .replace(/^(\s*-\s*)"(\$\{[A-Z0-9_]+\}):(\$\{[A-Z0-9_]+\})"(\s*)$/gm, '$1"127.0.0.1:$2:$3"$4');
  const target = join(outDir, file.replace(/\.yaml$/, ".piops.yaml"));
  writeFileSync(target, "name: piops-demo\n" + stripped + "\n", "utf8");
  generated.push(target);
}

// 只对本次链路实际使用的入口做 localhost 绑定；其余端口保持 Demo 默认并在 manifest 标注
// 端口已在上面逐行改写为 127.0.0.1 绑定，这里只保留项目名，避免 compose 序列合并导致重复发布。
const localhostOverride = [
  "name: piops-demo",
  "services:",
  "  product-catalog:",
  '    ports: ["127.0.0.1:${PRODUCT_CATALOG_PORT}:${PRODUCT_CATALOG_PORT}"]',
  "    deploy:",
  "      resources:",
  "        limits:",
  "          memory: 256M",
  "    environment:",
  "      GOMEMLIMIT: 200MiB",
  "  jaeger:",
  '    ports: ["127.0.0.1:${JAEGER_UI_PORT}:${JAEGER_UI_PORT}"]',
  "  opensearch:",
  '    ports: ["127.0.0.1:9200:9200"]',
  "",
].join("\n");
const overridePath = join(outDir, "piops.localhost.yaml");
writeFileSync(overridePath, localhostOverride, "utf8");
generated.push(overridePath);

const composeArgs = [
  "compose",
  ...generated.flatMap((file) => ["-f", file]),
  "--project-name",
  "piops-demo",
  "--env-file",
  join(demoDir, ".env"),
  "config",
  "--quiet",
];

let composeOk = true;
let composeError = "";
try {
  execFileSync("docker", composeArgs, { cwd: rootDir, encoding: "utf8", timeout: 60_000, stdio: ["ignore", "pipe", "pipe"] });
} catch (error) {
  composeOk = false;
  composeError = ((error as { stderr?: string }).stderr ?? (error as Error).message).trim().slice(0, 2000);
}

const manifest = {
  preparedAt: new Date().toISOString(),
  demo: { tag: lock.demo.tag, commit: head, composeFiles: COMPOSE_FILES },
  generated: generated.map((file) => ({ file, sha256: sha256(readFileSync(file, "utf8")) })),
  containerNameStripped: true,
  hostBindings: {
    localhost: ["frontend:8080", "prometheus:9090", "jaeger:16686", "jaeger:4317", "opensearch:9200", "grafana:3001"],
    note: "其余 Demo 服务端口仍按上游 .env 绑定，G1 需实测并补充。",
  },
  composeConfig: { ok: composeOk, error: composeOk ? null : composeError },
  dockerEngineRequired: false,
};
const manifestPath = join(rootDir, "work/lab/manifest.json");
mkdirSync(join(rootDir, "work/lab"), { recursive: true });
writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + "\n", "utf8");

console.log(JSON.stringify({ ok: composeOk, demoHead: head, generated: generated.length, manifest: manifestPath, composeError: composeOk ? null : composeError }, null, 2));
if (!composeOk) process.exitCode = 1;
