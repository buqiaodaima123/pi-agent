import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

const rootDir = resolve(process.argv[2] ?? process.cwd());
const PKG_FILES = ["package.json", "config/services.json", "config/budgets.json", "config/telemetry-mapping.json", "config/model-pricing.json"];

function sha256File(rel: string): string | null {
  const path = join(rootDir, rel);
  if (!existsSync(path)) return null;
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function gitSha(args: string[]): string | null {
  try {
    return execFileSync("git", args, { cwd: rootDir, encoding: "utf8", timeout: 10_000 }).trim();
  } catch {
    return null;
  }
}

const pkg = JSON.parse(readFileSync(join(rootDir, "package.json"), "utf8")) as {
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
};

const lock = {
  schemaVersion: 1,
  generatedAt: new Date().toISOString(),
  node: process.version,
  packages: { ...(pkg.dependencies ?? {}), ...(pkg.devDependencies ?? {}) },
  demo: {
    repository: "https://github.com/open-telemetry/opentelemetry-demo",
    tag: "3.1.0",
    commit: "dedc0178918e260823323b8d95005a8cb924b007",
  },
  pi: {
    version: "1.5.2",
    commit: "b4afdddf44e059c67ccf5097e5317d913521b470",
  },
  workspace: (() => {
    const head = gitSha(["rev-parse", "HEAD"]);
    const status = head === null ? null : gitSha(["status", "--porcelain"]);
    return { head, dirty: status === null ? null : status !== "" };
  })(),
  configHashes: Object.fromEntries(
    PKG_FILES.map((rel) => [rel, sha256File(rel)]).filter((entry): entry is [string, string] => entry[1] !== null),
  ),
  notes: [
    "tsconfig 使用 skipLibCheck=true：pi-ai 依赖的 @google/genai 类型在无 DOM lib 环境下报错，属第三方 .d.ts 问题。",
    "telemetry-mapping.verified=false：G0 尚未用真实探针确认字段映射。",
  ],
};

const out = join(rootDir, "config/versions.lock.json");
writeFileSync(out, JSON.stringify(lock, null, 2) + "\n", "utf8");
console.log("wrote " + out);
console.log(JSON.stringify({ node: lock.node, demo: lock.demo.commit, files: Object.keys(lock.configHashes).length }, null, 2));
