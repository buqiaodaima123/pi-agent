import { join } from "node:path";
import {
  describeCapabilities,
  loadAppConfig,
  loadBudgets,
  loadServices,
  loadTelemetryMapping,
  ConfigError,
} from "./config.js";

// 本地开发从 .env 读取；容器环境由 compose 注入，文件不存在时保持 silent。
try {
  process.loadEnvFile();
} catch {
  /* 没有 .env 时使用进程环境变量 */
}

type Role = "api" | "worker" | "feishu" | "notifier" | "all" | "capabilities";

const role = (process.argv[2] ?? "capabilities") as Role;
const rootDir = process.cwd();

function fail(message: string): never {
  console.error("PiOps 启动失败：" + message);
  process.exit(1);
}

function loadAll() {
  try {
    const config = loadAppConfig();
    const services = loadServices(rootDir);
    const budgets = loadBudgets(rootDir);
    const telemetry = loadTelemetryMapping(rootDir);
    return { config, services, budgets, telemetry };
  } catch (error) {
    if (error instanceof ConfigError) fail(error.message);
    throw error;
  }
}

const loaded = loadAll();
const capabilities = describeCapabilities(loaded.config, loaded.services, loaded.telemetry);

switch (role) {
  case "capabilities": {
    console.log(JSON.stringify({ role, capabilities, budgets: loaded.budgets.queue.workerConcurrency }, null, 2));
    break;
  }
  case "api":
  case "worker":
  case "feishu":
  case "notifier":
  case "all": {
    fail("角色 " + role + " 在 G0 尚未实现（计划于 G2/G3 接入 Fastify、队列与飞书；当前仅提供 capabilities 自检）");
    break;
  }
  default: {
    fail("未知角色：" + String(role) + "（可用：capabilities）");
  }
}

void join;
