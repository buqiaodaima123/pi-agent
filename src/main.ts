import { resolve } from "node:path";
import { loadAppConfig, loadBudgets, loadServices, loadTelemetryMapping, describeCapabilities, ConfigError } from "./config.js";
import { createPool } from "./storage/db.js";
import { buildServer } from "./api/server.js";
import { runWorker } from "./worker.js";

type Role = "api" | "worker" | "bot" | "all" | "capabilities";

try {
  process.loadEnvFile();
} catch {
  /* 容器内由环境变量注入 */
}

const role = (process.argv[2] ?? "capabilities") as Role;
const rootDir = resolve(process.cwd());

function fail(message: string): never {
  console.error("PiOps 启动失败：" + message);
  process.exit(1);
}

function loadAll() {
  try {
    return {
      config: loadAppConfig(),
      services: loadServices(rootDir),
      budgets: loadBudgets(rootDir),
      mapping: loadTelemetryMapping(rootDir),
    };
  } catch (error) {
    if (error instanceof ConfigError) fail(error.message);
    throw error;
  }
}

const loaded = loadAll();
const capabilities = describeCapabilities(loaded.config, loaded.services, loaded.mapping);

if (role === "capabilities") {
  console.log(JSON.stringify({ role, capabilities, budgets: loaded.budgets.queue.workerConcurrency }, null, 2));
  process.exit(0);
}

const pool = createPool({ connectionString: loaded.config.databaseUrl });
const controller = new AbortController();
const shutdown = (signal: string): void => {
  if (controller.signal.aborted) return;
  console.error("[main] " + signal + " received, shutting down");
  controller.abort();
};
process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));

if (role === "api" || role === "all") {
  const app = buildServer({ pool, ...loaded, capabilities });
  await app.listen({ host: loaded.config.host, port: loaded.config.port });
  console.error("[main] api listening on http://" + loaded.config.host + ":" + loaded.config.port);
}

if (role === "bot" || role === "all") {
  if (!loaded.config.feishu.enabled) fail("FEISHU_ENABLED=false，无法启动飞书机器人");
  const secret = process.env["FEISHU_APP_SECRET"] ?? "";
  if (secret === "") fail("缺少 FEISHU_APP_SECRET");
  const { FeishuBot } = await import("./feishu/bot.js");
  const bot = new FeishuBot({ pool, appConfig: loaded.config, services: loaded.services, budgets: loaded.budgets, secret });
  await bot.start();
  console.error("[main] feishu bot started");
}

if (role === "worker" || role === "all") {
  void runWorker({ pool, config: loaded.config, rootDir, signal: controller.signal }).catch((error: Error) => {
    console.error("[main] worker crashed: " + error.message);
    process.exitCode = 1;
  });
}

if (role !== "api" && role !== "worker" && role !== "bot" && role !== "all") {
  fail("未知角色：" + String(role) + "（可用：api/worker/bot/all/capabilities）");
}

controller.signal.addEventListener("abort", () => {
  void pool.end();
});
