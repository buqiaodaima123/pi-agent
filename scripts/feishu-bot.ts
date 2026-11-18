import { loadAppConfig, loadBudgets, loadServices } from "../src/config.js";
import { createPool } from "../src/storage/db.js";
import { FeishuBot } from "../src/feishu/bot.js";

process.loadEnvFile();
const config = loadAppConfig();
if (!config.feishu.enabled || config.feishu.appId === null) {
  console.error("FEISHU_ENABLED=false 或缺少 appId");
  process.exit(1);
}
const secret = process.env["FEISHU_APP_SECRET"] ?? "";
if (secret === "") {
  console.error("缺少 FEISHU_APP_SECRET");
  process.exit(1);
}
const pool = createPool({ connectionString: config.databaseUrl, maxConnections: 4 });
const bot = new FeishuBot({ pool, appConfig: config, services: loadServices(process.cwd()), budgets: loadBudgets(process.cwd()), secret });
await bot.start();
console.log("[bot] started");
