import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { closeQuietly, getProduct, listProducts, productCatalog } from "./lib/demo-client.js";

/**
 * 实验控制器（规格 §12–13）：注入、独立 oracle、恢复。
 * 只有它能操作 Docker/数据库；Agent 永远拿不到这些能力。
 */
const rootDir = resolve(process.cwd());
const composeDir = join(rootDir, "work/lab/compose");
const envFile = join(rootDir, "work/lab/demo.env");

const CASES = {
  D04: {
    service: "product-catalog",
    sha: "ebd7c04f7f681c734bec6c3a3c00c378f9fcc2b4",
    image: "piops/demo-product-catalog:d04-ebd7c04",
    baselineSha: "dedc0178918e260823323b8d95005a8cb924b007",
    baselineImage: "ghcr.io/open-telemetry/demo:3.1.0-product-catalog",
    patchId: "catalog_display_name",
    productId: "OLJCESPC7Z",
    expectMechanism: "schema_code_mismatch",
    symptom: "商品详情返回 NOT_FOUND，日志包含 42703 缺列错误",
  },
} as const;

type CaseId = keyof typeof CASES;
const caseId = (process.argv.find((a) => a.startsWith("--case="))?.split("=")[1] ?? "D04") as CaseId;
const action = process.argv[2] ?? "status";
const spec = CASES[caseId];
if (spec === undefined) {
  console.error("未知案例：" + caseId);
  process.exit(1);
}

function composeArgs(extraFiles: string[] = []): string[] {
  const files = [
    join(composeDir, "compose.piops.yaml"),
    join(composeDir, "compose.observability.piops.yaml"),
    join(composeDir, "demo.override.yaml"),
    ...extraFiles,
  ];
  return [
    "compose",
    ...files.flatMap((f) => ["-f", f]),
    "--project-name",
    "piops-demo",
    "--project-directory",
    join(rootDir, "vendor/opentelemetry-demo"),
    "--env-file",
    envFile,
  ];
}

function run(cmd: string, args: string[], allowFail = false): string {
  const result = spawnSync(cmd, args, { cwd: rootDir, encoding: "utf8", timeout: 600_000 });
  const out = (result.stdout ?? "") + (result.stderr ?? "");
  if (result.status !== 0 && !allowFail) throw new Error(cmd + " 失败：" + out.slice(0, 1500));
  return out;
}

function writeD04Override(): string {
  const file = join(composeDir, "piops.d04.yaml");
  writeFileSync(file, "name: piops-demo\nservices:\n  product-catalog:\n    image: " + spec.image + "\n    pull_policy: never\n", "utf8");
  return file;
}

async function waitFor(check: () => Promise<boolean>, timeoutMs: number, label: string): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise((r) => setTimeout(r, 3_000));
  }
  throw new Error("等待超时：" + label);
}

async function symptomPresent(): Promise<boolean> {
  const client = productCatalog();
  try {
    const products = await listProducts(client);
    if (products.length === 0) return false;
    try {
      await getProduct(client, spec.productId);
      return false; // 仍然正常，说明故障未生效
    } catch (error) {
      const message = (error as Error).message;
      return message.includes("NOT_FOUND") || message.includes("Internal");
    }
  } catch {
    return false;
  } finally {
    closeQuietly(client);
  }
}

async function logEvidence(minutes: number): Promise<{ total: number; sample: unknown }> {
  const body = {
    size: 3,
    sort: [{ "@timestamp": "desc" }],
    query: {
      bool: {
        filter: [
          { term: { "resource.service.name.keyword": "product-catalog" } },
          { range: { "@timestamp": { gte: "now-" + minutes + "m" } } },
          { match_phrase: { "attributes.error": "42703" } },
        ],
      },
    },
    _source: ["@timestamp", "body", "traceId", "attributes"],
  };
  const response = await fetch((process.env["OPENSEARCH_URL"] ?? "http://127.0.0.1:9200") + "/otel-logs*/_search", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(10_000),
  });
  const json = (await response.json()) as { hits?: { total?: { value: number }; hits?: Array<{ _source: unknown }> } };
  return { total: json.hits?.total?.value ?? 0, sample: json.hits?.hits?.[0]?._source ?? null };
}

function schemaHasDisplayName(): boolean {
  const out = run("docker", [
    "exec",
    "piops-demo-astronomy-db-1",
    "psql",
    "postgres://astronomy_user:astronomy_password@127.0.0.1/astronomy_db?sslmode=disable",
    "-tAc",
    "select count(*) from information_schema.columns where table_schema='catalog' and table_name='products' and column_name='display_name';",
  ]);
  return out.trim() === "1";
}

function imageId(tag: string): string {
  // 以镜像 tag 为准取 ID；容器 .Image 可能是重建前的旧实例
  return run("docker", ["image", "inspect", "--format", "{{.Id}}", tag]).trim();
}

function recordDeployment(sha: string, image: string, patchId: string | null): void {
  const config = {
    buildContextHash: "worktree-d04",
    patchId,
    imageTag: image,
    baseSha: spec.baselineSha,
    migrationApplied: false,
  };
  const cfgPath = join(rootDir, "work/lab/deployment-" + caseId + ".json");
  mkdirSync(join(rootDir, "work/lab"), { recursive: true });
  writeFileSync(cfgPath, JSON.stringify(config, null, 2) + "\n", "utf8");
  const out = run("node", ["--import", "tsx", "lab/record-deployment.ts", spec.service, sha, imageId(image), "false", "@" + cfgPath]);
  console.log("deployment: " + out.trim());
}

async function inject(): Promise<void> {
  console.log("[inject] " + caseId + " → " + spec.image);
  const file = writeD04Override();
  run("docker", [...composeArgs([file]), "up", "-d", "--no-build", spec.service]);
  await waitFor(symptomPresent, 120_000, "症状出现（GetProduct 失败、ListProducts 正常）");
  recordDeployment(spec.sha, spec.image, spec.patchId);
  // 遥测有摄取延迟（collector 批量 + 索引刷新），日志证据最多等 90s
  let logs = await logEvidence(10);
  if (logs.total === 0) {
    await waitFor(async () => (await logEvidence(10)).total > 0, 90_000, "错误日志入库（42703）");
    logs = await logEvidence(10);
  }
  const schemaMissing = !schemaHasDisplayName();
  console.log(JSON.stringify({ injected: true, logHits: logs.total, logSample: logs.sample, schemaMissing }, null, 2));
  if (logs.total === 0 || !schemaMissing) throw new Error("注入后的证据不完整：logs=" + logs.total + " schemaMissing=" + schemaMissing);
}

async function oracle(): Promise<void> {
  const checks: Array<{ name: string; ok: boolean; detail: unknown }> = [];
  const client = productCatalog();
  try {
    const products = await listProducts(client);
    checks.push({ name: "list_products_ok", ok: products.length > 0, detail: products.length });
    let getFailed = false;
    try {
      await getProduct(client, spec.productId);
    } catch (error) {
      getFailed = true;
      checks.push({ name: "get_product_fails", ok: true, detail: (error as Error).message });
    }
    if (!getFailed) checks.push({ name: "get_product_fails", ok: false, detail: "GetProduct 仍然成功" });
  } finally {
    closeQuietly(client);
  }
  const logs = await logEvidence(15);
  checks.push({ name: "log_42703_present", ok: logs.total > 0, detail: logs.total });
  checks.push({ name: "display_name_absent", ok: !schemaHasDisplayName(), detail: "catalog.products" });
  const failed = checks.filter((c) => !c.ok);
  console.log(JSON.stringify({ case: caseId, checks, ok: failed.length === 0 }, null, 2));
  if (failed.length > 0) process.exitCode = 1;
}

async function recover(): Promise<void> {
  console.log("[recover] " + caseId + " → 基线镜像 " + spec.baselineImage);
  run("docker", [...composeArgs(), "up", "-d", "--no-build", spec.service]);
  await waitFor(async () => {
    const client = productCatalog();
    try {
      await getProduct(client, spec.productId);
      return true;
    } catch {
      return false;
    } finally {
      closeQuietly(client);
    }
  }, 120_000, "恢复后 GetProduct 成功");
  run(
    "docker",
    ["exec", "piops-demo-astronomy-db-1", "psql", "postgres://astronomy_user:astronomy_password@127.0.0.1/astronomy_db?sslmode=disable", "-tAc", "alter table catalog.products drop column if exists display_name;"],
    true,
  );
  recordDeployment(spec.baselineSha, spec.baselineImage, null);
  console.log(JSON.stringify({ recovered: true, service: spec.service }, null, 2));
}

async function status(): Promise<void> {
  const client = productCatalog();
  try {
    const products = await listProducts(client);
    let detail = "ok";
    try {
      await getProduct(client, spec.productId);
    } catch (error) {
      detail = (error as Error).message;
    }
    console.log(JSON.stringify({ case: caseId, products: products.length, getProduct: detail, displayNameColumn: schemaHasDisplayName() }, null, 2));
  } finally {
    closeQuietly(client);
  }
}

switch (action) {
  case "inject":
    await inject();
    break;
  case "oracle":
    await oracle();
    break;
  case "recover":
    await recover();
    break;
  case "status":
    await status();
    break;
  default:
    console.error("用法: controller.ts <inject|oracle|recover|status> [--case=D04]");
    process.exit(1);
}
