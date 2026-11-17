import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { CASES, type CaseSpec } from "./cases.js";
import { closeQuietly, getProduct, listProducts, productCatalog } from "./lib/demo-client.js";

/**
 * 实验控制器（规格 §12–13）：prepare / inject / oracle / recover / status。
 * 只有它能操作 Docker 与数据库；Agent 拿不到这些能力。
 */
const rootDir = resolve(process.cwd());
const composeDir = join(rootDir, "work/lab/compose");
const envFile = join(rootDir, "work/lab/demo.env");
const frontend = process.env["FRONTEND_URL"] ?? "http://127.0.0.1:8080";

const caseId = process.argv.find((a) => a.startsWith("--case="))?.split("=")[1] ?? "D04";
const action = process.argv[2] ?? "status";

const spec: CaseSpec = (() => {
  const found = CASES[caseId];
  if (found === undefined) {
    console.error("未知案例：" + caseId + "（可用：" + Object.keys(CASES).join(", ") + "）");
    process.exit(1);
  }
  return found;
})();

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

async function waitFor(check: () => Promise<boolean>, timeoutMs: number, label: string): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise((r) => setTimeout(r, 3_000));
  }
  throw new Error("等待超时：" + label);
}

async function httpStatus(path: string): Promise<number> {
  try {
    const res = await fetch(frontend + path, { signal: AbortSignal.timeout(8_000) });
    return res.status;
  } catch {
    return 0;
  }
}

async function detailOk(): Promise<boolean> {
  return (await httpStatus("/api/products/" + (spec.productId ?? "OLJCESPC7Z"))) === 200;
}

async function symptomPresent(): Promise<boolean> {
  const client = productCatalog();
  try {
    const products = await listProducts(client);
    if (products.length === 0) return false;
    try {
      await getProduct(client, spec.productId ?? "OLJCESPC7Z");
      return false;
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
          { term: { "resource.service.name.keyword": spec.service } },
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
  return run("docker", ["image", "inspect", "--format", "{{.Id}}", tag]).trim();
}

function recordDeployment(sha: string, image: string, patchId: string | null): void {
  const cfgPath = join(rootDir, "work/lab/deployment-" + caseId + ".json");
  mkdirSync(join(rootDir, "work/lab"), { recursive: true });
  writeFileSync(
    cfgPath,
    JSON.stringify({ buildContextHash: "worktree-d04", patchId, imageTag: image, baseSha: spec.baselineSha, migrationApplied: false }, null, 2) + "\n",
    "utf8",
  );
  const out = run("node", ["--import", "tsx", "lab/record-deployment.ts", spec.service, sha, imageId(image), "false", "@" + cfgPath]);
  console.log("deployment: " + out.trim());
}

async function prepare(): Promise<void> {
  if (spec.kind === "fault") {
    await inject();
    return;
  }
  console.log("[prepare] " + caseId + "：切回基线镜像并生成正常流量");
  run("docker", [...composeArgs(), "up", "-d", "--no-build", spec.service]);
  await waitFor(detailOk, 120_000, "基线请求恢复 200");
  recordDeployment(spec.baselineSha, spec.baselineImage, null);
  run("node", ["--import", "tsx", "lab/workload.ts", spec.workload ?? "normal", "25"]);
  // 正常案例要求“分析窗口内没有上一场故障的残留错误”，否则数据脏了，判模型错是不公平的
  await waitFor(async () => (await logEvidence(3)).total === 0, 8 * 60_000, "最近 3 分钟无 42703 残留错误");
  console.log(JSON.stringify({ prepared: true, case: caseId, baselineSha: spec.baselineSha, workload: spec.workload ?? "normal", cleanWindowMinutes: 3 }, null, 2));
}

async function inject(): Promise<void> {
  if (spec.kind !== "fault") throw new Error(caseId + " 不是故障案例，请用 prepare");
  const patchImage = spec.patchImage;
  const patchSha = spec.patchSha;
  if (patchImage === undefined || patchSha === undefined) throw new Error(caseId + " 缺少 patch 配置");

  console.log("[inject] " + caseId + " → " + patchImage);
  const override = join(composeDir, "piops." + caseId.toLowerCase() + ".yaml");
  writeFileSync(override, "name: piops-demo\nservices:\n  product-catalog:\n    image: " + patchImage + "\n    pull_policy: never\n", "utf8");
  run("docker", [...composeArgs([override]), "up", "-d", "--no-build", spec.service]);
  await waitFor(symptomPresent, 120_000, "症状出现（详情失败、列表正常）");
  recordDeployment(patchSha, patchImage, spec.patchId ?? null);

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

  if (spec.kind === "normal") {
    checks.push({ name: "detail_200", ok: (await httpStatus("/api/products/" + (spec.productId ?? "OLJCESPC7Z"))) === 200, detail: "GET /api/products/{id}" });
    checks.push({ name: "list_200", ok: (await httpStatus("/api/products")) === 200, detail: "GET /api/products" });
    const logs = await logEvidence(15);
    checks.push({ name: "no_42703_in_window", ok: logs.total === 0, detail: logs.total });
  } else {
    const client = productCatalog();
    try {
      const products = await listProducts(client);
      checks.push({ name: "list_products_ok", ok: products.length > 0, detail: products.length });
      try {
        await getProduct(client, spec.productId ?? "OLJCESPC7Z");
        checks.push({ name: "get_product_fails", ok: false, detail: "GetProduct 仍然成功" });
      } catch (error) {
        checks.push({ name: "get_product_fails", ok: true, detail: (error as Error).message });
      }
    } finally {
      closeQuietly(client);
    }
    const logs = await logEvidence(15);
    checks.push({ name: "log_42703_present", ok: logs.total > 0, detail: logs.total });
    checks.push({ name: "display_name_absent", ok: !schemaHasDisplayName(), detail: "catalog.products" });
  }

  const failed = checks.filter((c) => !c.ok);
  console.log(JSON.stringify({ case: caseId, kind: spec.kind, checks, ok: failed.length === 0 }, null, 2));
  if (failed.length > 0) process.exitCode = 1;
}

async function recover(): Promise<void> {
  console.log("[recover] " + caseId + " → 基线镜像 " + spec.baselineImage);
  run("docker", [...composeArgs(), "up", "-d", "--no-build", spec.service]);
  await waitFor(async () => {
    const client = productCatalog();
    try {
      await getProduct(client, spec.productId ?? "OLJCESPC7Z");
      return true;
    } catch {
      return false;
    } finally {
      closeQuietly(client);
    }
  }, 120_000, "恢复后详情请求成功");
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
      await getProduct(client, spec.productId ?? "OLJCESPC7Z");
    } catch (error) {
      detail = (error as Error).message;
    }
    console.log(JSON.stringify({ case: caseId, kind: spec.kind, products: products.length, getProduct: detail, displayNameColumn: schemaHasDisplayName() }, null, 2));
  } finally {
    closeQuietly(client);
  }
}

switch (action) {
  case "prepare":
    await prepare();
    break;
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
    console.error("用法: controller.ts <prepare|inject|oracle|recover|status> [--case=D04|D06]");
    process.exit(1);
}
