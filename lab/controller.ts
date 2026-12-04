import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { CASES, type CaseSpec } from "./cases.js";
import { closeQuietly, getProduct, listProducts, productCatalog } from "./lib/demo-client.js";

/** 实验控制器（规格 §12–13）：prepare / inject / oracle / recover / status。 */
const rootDir = resolve(process.cwd());
const composeDir = join(rootDir, "work/lab/compose");
const envFile = join(rootDir, "work/lab/demo.env");
const frontend = process.env["FRONTEND_URL"] ?? "http://127.0.0.1:8080";
const flagsPath = join(rootDir, "work/lab/flagd/demo.flagd.json");
const vendorFlagsPath = join(rootDir, "vendor/opentelemetry-demo/src/flagd/demo.flagd.json");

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
  const files = [join(composeDir, "compose.piops.yaml"), join(composeDir, "compose.observability.piops.yaml"), join(composeDir, "demo.override.yaml"), ...extraFiles];
  return ["compose", ...files.flatMap((f) => ["-f", f]), "--project-name", "piops-demo", "--project-directory", join(rootDir, "vendor/opentelemetry-demo"), "--env-file", envFile];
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
    const res = await fetch(frontend + path, { signal: AbortSignal.timeout(20_000) });
    return res.status;
  } catch {
    return 0;
  }
}

async function timedCheckout(country: string, currency: string): Promise<{ status: number; ms: number }> {
  const userId = crypto.randomUUID();
  await fetch(frontend + "/api/cart", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ userId, item: { productId: spec.productId ?? "OLJCESPC7Z", quantity: 1 } }),
    signal: AbortSignal.timeout(10_000),
  });
  const started = Date.now();
  const res = await fetch(frontend + "/api/checkout?currencyCode=" + currency, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      userId,
      userCurrency: currency,
      email: "probe@example.com",
      address: { streetAddress: "1 Demo Street", city: country === "Japan" ? "Tokyo" : "San Francisco", state: "CA", country, zipCode: "94016" },
      creditCard: { creditCardNumber: "4432801561520454", creditCardCvv: 672, creditCardExpirationYear: 2030, creditCardExpirationMonth: 1 },
    }),
    signal: AbortSignal.timeout(30_000),
  });
  await res.text();
  return { status: res.status, ms: Date.now() - started };
}

async function detailLatency(): Promise<{ status: number; ms: number }> {
  const started = Date.now();
  const res = await fetch(frontend + "/api/products/" + (spec.productId ?? "OLJCESPC7Z"), { signal: AbortSignal.timeout(20_000) });
  await res.text();
  return { status: res.status, ms: Date.now() - started };
}

function setFlags(overrides: Readonly<Record<string, string>> | null): void {
  const base = JSON.parse(readFileSync(vendorFlagsPath, "utf8")) as { flags: Record<string, { defaultVariant: string }> };
  if (overrides !== null) {
    for (const [flag, variant] of Object.entries(overrides)) {
      const target = base.flags[flag];
      if (target === undefined) throw new Error("未知 flag：" + flag);
      target.defaultVariant = variant;
    }
  }
  writeFileSync(flagsPath, JSON.stringify(base, null, 2) + "\n", "utf8");
}

async function logEvidence(minutes: number, since?: string, missingColumn?: string): Promise<{ total: number }> {
  const filter: unknown[] = [
    { term: { "resource.service.name.keyword": spec.service } },
    { range: { "@timestamp": { gte: since ?? "now-" + minutes + "m" } } },
    { match_phrase: { "attributes.error": "42703" } },
  ];
  if (missingColumn !== undefined) filter.push({ match_phrase: { "attributes.error": "p." + missingColumn } });
  const response = await fetch((process.env["OPENSEARCH_URL"] ?? "http://127.0.0.1:9200") + "/otel-logs*/_count", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ query: { bool: { filter } } }),
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) throw new Error("OpenSearch count HTTP " + response.status);
  const json = (await response.json()) as { count: number; _shards?: { failed?: number } };
  if ((json._shards?.failed ?? 0) > 0) throw new Error("OpenSearch count incomplete");
  return { total: json.count };
}

function schemaHasColumn(column: "marketing_title" | "display_name"): boolean {
  const out = run("docker", ["exec", "piops-demo-astronomy-db-1", "psql", "postgres://astronomy_user:astronomy_password@127.0.0.1/astronomy_db?sslmode=disable", "-tAc", "select count(*) from information_schema.columns where table_schema='catalog' and table_name='products' and column_name='" + column + "';"]);
  return out.trim() === "1";
}

function recordDeployment(sha: string, patchId: string | null, expectedImage?: string): void {
  const [image, imageId, status] = run("docker", [
    "inspect", "--format", "{{.Config.Image}}|{{.Image}}|{{.State.Status}}", "piops-demo-" + spec.service + "-1",
  ]).trim().split("|");
  if (!image || !imageId || status !== "running" || (expectedImage !== undefined && image !== expectedImage)) {
    throw new Error("无法确认 " + spec.service + " 的运行镜像");
  }
  const cfgPath = join(rootDir, "work/lab/deployment-" + caseId + ".json");
  mkdirSync(join(rootDir, "work/lab"), { recursive: true });
  writeFileSync(cfgPath, JSON.stringify({ buildContextHash: "worktree-d04", patchId, imageTag: image, baseSha: spec.baselineSha, migrationApplied: patchId === "catalog_display_name" ? true : false }, null, 2) + "\n", "utf8");
  console.log("deployment: " + run("node", ["--import", "tsx", "lab/record-deployment.ts", spec.service, sha, imageId, "false", "@" + cfgPath]).trim());
}

async function ensureBaselineImage(): Promise<void> {
  // 开关类案例必须在基线镜像上跑：上一个案例可能留下的补丁镜像会让现象不纯
  run("docker", [...composeArgs(), "up", "-d", "--no-build", "product-catalog"]);
  await waitFor(async () => (await httpStatus("/api/products/" + (spec.productId ?? "OLJCESPC7Z"))) === 200, 120_000, "基线镜像详情 200");
}

let shippingControl: { usMs: number; internationalMs: number } | undefined;

async function applyFlagPrepare(): Promise<void> {
  if (spec.flags === undefined) throw new Error(caseId + " 缺少 flags 配置");
  await ensureBaselineImage();
  if (spec.oracle === "intl_slow") {
    setFlags(null);
    const us = await verifyCheckoutBaseline();
    const international = await timedCheckout("Japan", "JPY");
    if (international.status !== 200) throw new Error("故障注入前国际结算未能成功，跳过该试验");
    shippingControl = { usMs: us.ms, internationalMs: international.ms };
    console.log("[baseline] " + JSON.stringify(shippingControl));
  }
  console.log("[prepare] " + caseId + "：打开开关 " + JSON.stringify(spec.flags));
  setFlags(spec.flags);
  await new Promise((r) => setTimeout(r, 5_000)); // 等 flagd 热加载
  if (spec.restartServices !== undefined) {
    for (const svc of spec.restartServices) {
      console.log("[prepare] 重启 " + svc + " 以清掉长连接");
      run("docker", ["restart", "piops-demo-" + svc + "-1"]);
    }
    await new Promise((r) => setTimeout(r, 8_000));
  }
  console.log("OBSERVATION_START=" + new Date().toISOString());
  if (spec.traffic !== undefined) {
    console.log("[prepare] 生成流量 " + spec.traffic.profile + " " + spec.traffic.seconds + "s");
    run("node", ["--import", "tsx", "lab/workload.ts", spec.traffic.profile, String(spec.traffic.seconds)]);
  }
  await oracle();
  if (spec.oracle === "intl_slow" && process.argv.includes("--ensure-telemetry")) {
    // Retain the fault across additional minute-based OTLP histogram exports.
    run("node", ["--import", "tsx", "lab/workload.ts", spec.traffic!.profile, "135"]);
  }
}

async function applyMigrationPrepare(): Promise<void> {
  console.log("[prepare] " + caseId + "：部署补丁版本并执行迁移");
  if (spec.patchImage === undefined || spec.patchSha === undefined) throw new Error(caseId + " 缺少 patch 配置");
  const override = join(composeDir, "piops." + caseId.toLowerCase() + ".yaml");
  writeFileSync(override, "name: piops-demo\nservices:\n  product-catalog:\n    image: " + spec.patchImage + "\n    pull_policy: never\n", "utf8");
  run("docker", [...composeArgs([override]), "up", "-d", "--no-build", spec.service]);
  run("docker", ["exec", "piops-demo-astronomy-db-1", "psql", "postgres://postgres:changeit@127.0.0.1/astronomy_db?sslmode=disable", "-tAc", "alter table catalog.products add column if not exists display_name text;"]);
  await waitFor(async () => (await httpStatus("/api/products/" + (spec.productId ?? "OLJCESPC7Z"))) === 200, 120_000, "迁移后详情返回 200");
  recordDeployment(spec.patchSha, spec.patchId ?? null, spec.patchImage);
  await oracle();
}

async function prepare(): Promise<void> {
  if (spec.kind === "flag") return applyFlagPrepare();
  if (spec.kind === "migration") return applyMigrationPrepare();
  if (spec.kind === "fault") return inject();
  if (spec.kind === "stop") return stopService();
  if (spec.kind === "config") return applyConfigPrepare();
  if (spec.kind === "recovered") return applyRecoveredPrepare();
  if (spec.kind === "lock") return applyLockPrepare();
  console.log("[prepare] " + caseId + "：切回基线镜像并生成正常流量");
  setFlags(null);
  run("docker", [...composeArgs(), "up", "-d", "--no-build", spec.service]);
  await waitFor(async () => (await httpStatus("/api/products/" + (spec.productId ?? "OLJCESPC7Z"))) === 200, 120_000, "基线请求恢复 200");
  recordDeployment(spec.baselineSha, null);
  run("node", ["--import", "tsx", "lab/workload.ts", spec.workload ?? "normal", "25"]);
  await waitFor(async () => (await logEvidence(3)).total === 0, 8 * 60_000, "最近 3 分钟无 42703 残留错误");
  await oracle();
}

async function applyConfigPrepare(): Promise<void> {
  console.log("[prepare] " + caseId + "：把 checkout 的 PAYMENT_ADDR 指向错误端口");
  const override = join(composeDir, "piops." + caseId.toLowerCase() + ".yaml");
  writeFileSync(
    override,
    "name: piops-demo\nservices:\n  checkout:\n    environment:\n      PAYMENT_ADDR: payment:50052\n",
    "utf8",
  );
  run("docker", [...composeArgs([override]), "up", "-d", "--no-build", "checkout"]);
  await new Promise((r) => setTimeout(r, 8_000));
  if (spec.traffic !== undefined) {
    run("node", ["--import", "tsx", "lab/workload.ts", spec.traffic.profile, String(spec.traffic.seconds)], true);
  }
  await oracle();
}

async function applyRecoveredPrepare(): Promise<void> {
  console.log("[prepare] " + caseId + "：先制造故障，再恢复，确保窗口内只有恢复后的正常流量");
  if (spec.patchImage === undefined || spec.patchSha === undefined) throw new Error(caseId + " 缺少 patch 配置");
  const override = join(composeDir, "piops." + caseId.toLowerCase() + ".yaml");
  writeFileSync(override, "name: piops-demo\nservices:\n  product-catalog:\n    image: " + spec.patchImage + "\n    pull_policy: never\n", "utf8");
  run("docker", [...composeArgs([override]), "up", "-d", "--no-build", "product-catalog"]);
  await waitFor(symptomPresent, 120_000, "故障症状出现");
  run("docker", [...composeArgs(), "up", "-d", "--no-build", "product-catalog"]);
  run("docker", ["exec", "piops-demo-astronomy-db-1", "psql", "postgres://postgres:changeit@127.0.0.1/astronomy_db?sslmode=disable", "-tAc", "alter table catalog.products drop column if exists display_name;"], true);
  await waitFor(async () => (await httpStatus("/api/products/" + (spec.productId ?? "OLJCESPC7Z"))) === 200, 120_000, "恢复后详情 200");
  await waitFor(async () => (await logEvidence(3)).total === 0, 8 * 60_000, "最近 3 分钟无 42703");
  recordDeployment(spec.baselineSha, null);
  // 容器重启后会有冷启动/建连抖动：等到连续 3 次详情 <100ms，再静置 60s 让窗口只剩正常请求
  let stable = 0;
  const stabilizeDeadline = Date.now() + 4 * 60_000;
  while (Date.now() < stabilizeDeadline && stable < 3) {
    const probe = await detailLatency();
    stable = probe.status === 200 && probe.ms < 100 ? stable + 1 : 0;
    await new Promise((r) => setTimeout(r, 2_000));
  }
  console.log("[prepare] 稳定探测通过（stable=" + stable + "），静置 90s 让窗口只剩稳定流量");
  await new Promise((r) => setTimeout(r, 90_000));
  await oracle();
}

async function applyLockPrepare(): Promise<void> {
  const override = join(composeDir, "piops." + caseId.toLowerCase() + ".yaml");
  // Attribute the waiting connection and let the application observe its own bounded query failure.
  writeFileSync(override, "services:\n  " + spec.service + ":\n    environment:\n      PGAPPNAME: " + spec.service +
    "\n      PGOPTIONS: '-c lock_timeout=6500'\n", "utf8");
  run("docker", [...composeArgs([override]), "up", "-d", "--no-build", spec.service]);
  await waitFor(async () => (await detailLatency()).status === 200, 60_000, "启用实验室连接标识后的商品详情正常");
  const baseline = await detailLatency();
  if (baseline.status !== 200) throw new Error("持锁前商品详情未恢复正常");
  console.log("[baseline] product detail HTTP " + baseline.status + " (" + baseline.ms + "ms)");
  const url = "postgres://postgres:changeit@127.0.0.1/astronomy_db?sslmode=disable";
  const container = "piops-demo-astronomy-db-1";
  const app = "piops-fixture-" + caseId;
  const hasLock = (blocked: boolean) => run("docker", ["exec", container, "psql", url, "-tAc",
    "SELECT EXISTS (SELECT 1 FROM pg_locks AS held JOIN pg_stat_activity AS owner ON owner.pid=held.pid " +
    "WHERE owner.application_name='" + app + "' AND held.relation='catalog.products'::regclass " +
    "AND held.mode='AccessExclusiveLock' AND held.granted " +
    (blocked ? "AND EXISTS (SELECT 1 FROM pg_locks AS waiting WHERE waiting.relation=held.relation AND NOT waiting.granted AND held.pid=ANY(pg_blocking_pids(waiting.pid)))" : "") +
    ");"]).trim() === "t";
  run("docker", ["exec", "-d", "-e", "PGAPPNAME=" + app, container, "psql", url, "-c",
    "begin; lock table catalog.products in access exclusive mode; select pg_sleep(180); commit;"]);
  await waitFor(async () => hasLock(false), 15_000, "受控事务持有指定 catalog 表锁");
  console.log("OBSERVATION_START=" + new Date().toISOString());
  const catalog = productCatalog();
  const grpcProbe = getProduct(catalog, spec.productId ?? "OLJCESPC7Z")
    .then(() => ({ ok: true, code: null }), (error: { code?: number }) => ({ ok: false, code: error.code ?? null }));
  const blockedRequest = fetch(frontend + "/api/products/" + (spec.productId ?? "OLJCESPC7Z"), { signal: AbortSignal.timeout(9_000) })
    .then((result) => result.status)
    .catch((error) => { if (error instanceof DOMException && error.name === "TimeoutError") return 0; throw error; });
  // Immediately attach a handler while the independent database oracle observes the blocking PID.
  void blockedRequest.catch(() => undefined);
  try {
    await waitFor(async () => hasLock(true), 15_000, "商品请求被本次注入事务阻塞");
    const status = await blockedRequest;
    const grpc = await Promise.race([grpcProbe, new Promise<never>((_, reject) => {
      setTimeout(() => reject(new Error("商品 gRPC 探针超时")), 10_000).unref();
    })]);
    if (grpc.ok || status !== 0 && status !== 404 && status !== 500 && status !== 504) throw new Error("实际商品请求未表现为阻塞");
    console.log(JSON.stringify({ case: caseId, ok: true, checks: { relation: "catalog.products", blocker: app,
      waiterObserved: true, productStatus: status, grpcStatus: grpc.code } }));
  } finally {
    closeQuietly(catalog);
  }
  if (process.argv.includes("--ensure-telemetry") && spec.traffic !== undefined) {
    run("node", ["--import", "tsx", "lab/workload.ts", spec.traffic.profile, "22"]);
  }
}

async function stopService(): Promise<void> {
  const target = spec.service === "checkout" ? "payment" : spec.service;
  await verifyCheckoutBaseline();
  console.log("[prepare] " + caseId + "：停掉依赖服务 " + target);
  run("docker", ["stop", "piops-demo-" + target + "-1"]);
  console.log("OBSERVATION_START=" + new Date().toISOString());
  if (spec.traffic !== undefined) {
    run("node", ["--import", "tsx", "lab/workload.ts", spec.traffic.profile, String(spec.traffic.seconds)], true);
  }
  await waitFor(async () => (await httpStatus("/api/products/" + (spec.productId ?? "OLJCESPC7Z"))) === 200, 60_000, "商品详情仍正常");
  await oracle();
}

async function verifyCheckoutBaseline(): Promise<{ status: number; ms: number }> {
  let healthy = { status: 0, ms: 0 };
  await waitFor(async () => {
    try {
      healthy = await timedCheckout("United States", "USD");
      console.log("[baseline] checkout HTTP " + healthy.status + " (" + healthy.ms + "ms)");
      return healthy.status === 200;
    } catch (error) {
      if (!(error instanceof DOMException && error.name === "TimeoutError")) throw error;
      console.warn("[baseline] Checkout 探针超时，等待后再试");
      return false;
    }
  }, 45_000, "故障注入前 Checkout 成功");
  return healthy;
}

async function inject(): Promise<void> {
  if (spec.kind !== "fault") throw new Error(caseId + " 不是故障案例");
  const patchImage = spec.patchImage;
  const patchSha = spec.patchSha;
  if (patchImage === undefined || patchSha === undefined) throw new Error(caseId + " 缺少 patch 配置");
  const baselineDetail = await detailLatency();
  console.log("[baseline] product detail HTTP " + baselineDetail.status + " (" + baselineDetail.ms + "ms)");
  if (baselineDetail.status !== 200) throw new Error("故障注入前商品详情未能成功，跳过该试验");
  console.log("[inject] " + caseId + " → " + patchImage);
  // 先把 schema 恢复成基线（去掉可能残留的 display_name），否则补丁版本不会报错
  run("docker", ["exec", "piops-demo-astronomy-db-1", "psql", "postgres://postgres:changeit@127.0.0.1/astronomy_db?sslmode=disable", "-tAc", "alter table catalog.products drop column if exists display_name;"], true);
  const override = join(composeDir, "piops." + caseId.toLowerCase() + ".yaml");
  writeFileSync(override, "name: piops-demo\nservices:\n  product-catalog:\n    image: " + patchImage + "\n    pull_policy: never\n", "utf8");
  run("docker", [...composeArgs([override]), "up", "-d", "--no-build", spec.service]);
  const start = new Date().toISOString();
  const missingColumn = spec.expectedMissingColumn ?? "display_name";
  console.log("OBSERVATION_START=" + start);
  await waitFor(symptomPresent, 120_000, "症状出现（详情失败、列表正常）");
  recordDeployment(patchSha, spec.patchId ?? null, patchImage);
  if (spec.traffic !== undefined) {
    run("node", ["--import", "tsx", "lab/workload.ts", spec.traffic.profile, String(spec.traffic.seconds)]);
  }
  let logCount = 0;
  await waitFor(async () => {
    try {
      logCount = (await logEvidence(10, start, missingColumn)).total;
      return logCount > 0;
    } catch (error) {
      if (!(error instanceof DOMException && error.name === "TimeoutError")) throw error;
      console.warn("OpenSearch 计数超时，等待后重试");
      return false;
    }
  }, 90_000, "本次观察窗的缺列日志入库（42703）");
  if (spec.extraDeploy !== undefined) {
    console.log("[inject] 追加无关发布：" + spec.extraDeploy.service);
    const imageId = run("docker", ["image", "inspect", "--format", "{{.Id}}", spec.extraDeploy.image], true).trim() || "sha256:unknown";
    const cfgPath = join(rootDir, "work/lab/deployment-extra-" + caseId + ".json");
    writeFileSync(cfgPath, JSON.stringify({ buildContextHash: "unrelated", patchId: null, imageTag: spec.extraDeploy.image, baseSha: spec.extraDeploy.sha, migrationApplied: false }, null, 2) + "\n", "utf8");
    console.log("deployment-extra: " + run("node", ["--import", "tsx", "lab/record-deployment.ts", spec.extraDeploy.service, spec.extraDeploy.sha, imageId, "false", "@" + cfgPath]).trim());
  }
  console.log(JSON.stringify({ injected: true, logHits: logCount, missingColumn }, null, 2));
  await oracle(logCount);
}

async function symptomPresent(): Promise<boolean> {
  const client = productCatalog();
  try {
    const products = await listProducts(client);
    if (products.length === 0) return false;
    try {
      await getProduct(client, spec.productId ?? "OLJCESPC7Z");
      return false;
    } catch {
      return true;
    }
  } catch {
    return false;
  } finally {
    closeQuietly(client);
  }
}

async function oracle(confirmedLogCount?: number): Promise<void> {
  const checks: Array<{ name: string; ok: boolean; detail: unknown }> = [];
  const kind = spec.oracle ?? "detail_ok";

  if (kind === "detail_ok" || kind === "migration_ok") {
    const detail = await detailLatency();
    checks.push({ name: "detail_200", ok: detail.status === 200, detail: detail });
    if (kind === "migration_ok") checks.push({ name: "display_name_present", ok: schemaHasColumn("display_name"), detail: "catalog.products" });
    if (kind === "detail_ok") {
      const logs = await logEvidence(3);
      checks.push({ name: "no_42703_in_window_3m", ok: logs.total === 0, detail: logs.total });
    }
  } else if (kind === "catalog_schema") {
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
    const missingColumn = spec.expectedMissingColumn ?? "display_name";
    const logCount = confirmedLogCount ?? (await logEvidence(15, undefined, missingColumn)).total;
    checks.push({ name: "log_42703_present", ok: logCount > 0, detail: logCount });
    checks.push({ name: "schema_column_absent", ok: !schemaHasColumn(missingColumn), detail: "catalog.products." + missingColumn });
  } else if (kind === "checkout_500") {
    // quote/payment 不可达时，前端代理可能 15s 超时返回 504，两者都算依赖失败
    const checkout = await timedCheckout("United States", "USD");
    checks.push({ name: "checkout_failed", ok: checkout.status === 500 || checkout.status === 504, detail: checkout });
  } else if (kind === "checkout_declined") {
    const checkout = await timedCheckout("United States", "USD");
    checks.push({ name: "checkout_422", ok: checkout.status === 422, detail: checkout });
    checks.push({ name: "detail_ok", ok: (await detailLatency()).status === 200, detail: "product detail" });
  } else if (kind === "checkout_slow_fail") {
    // 依赖不可达的签名是 500（连接被拒/超时），不强制要求慢：连接被拒会快速失败
    const checkout = await timedCheckout("United States", "USD");
    checks.push({ name: "checkout_500", ok: checkout.status === 500, detail: checkout });
    checks.push({ name: "not_declined_422", ok: checkout.status !== 422, detail: checkout.status });
  } else if (kind === "intl_slow") {
    const us = await timedCheckout("United States", "USD");
    const intl = await timedCheckout("Japan", "JPY");
    const injectedDelayMs = Number(/^([\d.]+)sec$/.exec(spec.flags?.intlShippingSlowdown ?? "")?.[1] ?? "0") * 1_000;
    const minimumAddedMs = Math.max(4_000, injectedDelayMs * 0.6);
    const addedMs = intl.ms - Math.max(us.ms, shippingControl?.internationalMs ?? 0);
    checks.push({ name: "us_checkout_200", ok: us.status === 200, detail: us });
    checks.push({ name: "intl_selective_slowdown", ok: intl.status === 200 && addedMs >= minimumAddedMs,
      detail: { ...intl, before: shippingControl, addedMs, minimumAddedMs } });
  } else if (kind === "catalog_slow") {
    const samples: Array<{ status: number; ms: number }> = [];
    for (let i = 0; i < 4; i += 1) {
      samples.push(await detailLatency());
      await new Promise((r) => setTimeout(r, 3_000));
    }
    const slow = samples.some((s) => s.ms > 2_000 || s.status === 504);
    checks.push({ name: "observed_slow_or_timeout", ok: slow, detail: samples });
    checks.push({ name: "some_requests_ok", ok: samples.some((s) => s.status === 200), detail: samples.map((s) => s.status) });
  }

  const failed = checks.filter((c) => !c.ok);
  console.log(JSON.stringify({ case: caseId, kind: spec.kind, oracle: kind, checks, ok: failed.length === 0 }, null, 2));
  if (failed.length > 0) process.exitCode = 1;
}

async function recover(): Promise<void> {
  console.log("[recover] " + caseId + " → 基线（开关复位 + 基线镜像）");
  setFlags(null);
  if (spec.kind === "stop") {
    const target = spec.service === "checkout" ? "payment" : spec.service;
    run("docker", ["start", "piops-demo-" + target + "-1"], true);
  }
  if (spec.kind === "config") {
    run("docker", [...composeArgs(), "up", "-d", "--no-build", "checkout"], true);
  }
  if (spec.kind === "lock") {
    run("docker", ["exec", "piops-demo-astronomy-db-1", "psql", "postgres://postgres:changeit@127.0.0.1/astronomy_db?sslmode=disable", "-tAc",
      "select pg_terminate_backend(pid) from pg_stat_activity where application_name='piops-fixture-" + caseId + "' and pid <> pg_backend_pid();"], true);
  }
  run("docker", [...composeArgs(), "up", "-d", "--no-build", spec.service]);
  await waitFor(async () => (await httpStatus("/api/products/" + (spec.productId ?? "OLJCESPC7Z"))) === 200, 120_000, "恢复后详情 200");
  if (caseId === "D08" || caseId === "D04" || caseId === "D07") {
    run("docker", ["exec", "piops-demo-astronomy-db-1", "psql", "postgres://postgres:changeit@127.0.0.1/astronomy_db?sslmode=disable", "-tAc", "alter table catalog.products drop column if exists display_name;"], true);
  }
  recordDeployment(spec.baselineSha, null);
  console.log(JSON.stringify({ recovered: true, service: spec.service }, null, 2));
}

async function status(): Promise<void> {
  console.log(JSON.stringify({ case: caseId, kind: spec.kind, oracle: spec.oracle, flags: spec.flags ?? null, goldVerdict: spec.goldVerdict, goldMechanism: spec.goldMechanism ?? null }, null, 2));
}

switch (action) {
  case "prepare": await prepare(); break;
  case "inject": await inject(); break;
  case "oracle": await oracle(); break;
  case "recover": await recover(); break;
  case "status": await status(); break;
  default:
    console.error("用法: controller.ts <prepare|inject|oracle|recover|status> [--case=D01..D08]");
    process.exit(1);
}
