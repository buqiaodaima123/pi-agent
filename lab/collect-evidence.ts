import { once } from "node:events";
import { loadAppConfig, loadServices } from "../src/config.js";
import { createPool } from "../src/storage/db.js";
import { startOperationalSampler } from "./operational-sampler.js";

try { process.loadEnvFile(); } catch { /* shell environment */ }
const config = loadAppConfig();
const pool = createPool({ connectionString: config.databaseUrl, maxConnections: 2 });
const sampler = startOperationalSampler(pool, loadServices(process.cwd()), config.sources.businessDbReadonlyUrl);
const stop = new AbortController();
process.once("SIGINT", () => stop.abort());
process.once("SIGTERM", () => stop.abort());
try {
  await sampler.ready();
  console.log("Collecting lab operational evidence. Ctrl+C to stop.");
  if (!stop.signal.aborted) await once(stop.signal, "abort");
} finally {
  await sampler.stop();
  await pool.end();
}
