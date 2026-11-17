import { execFileSync } from "node:child_process";
import { loadTelemetryMapping } from "../src/config.js";

/** 环境验真（规格 §19 G1）：所有断言都基于真实响应，不用默认值顶替。 */
type Check = { name: string; ok: boolean; detail: unknown };
const checks: Check[] = [];

async function http(url: string, init?: RequestInit): Promise<{ status: number; body: string }> {
  try {
    const res = await fetch(url, { ...init, signal: AbortSignal.timeout(8_000) });
    return { status: res.status, body: await res.text() };
  } catch (error) {
    return { status: 0, body: (error as Error).message };
  }
}

function dockerPs(): string {
  try {
    return execFileSync("docker", ["ps", "--filter", "label=com.docker.compose.project=piops-demo", "--format", "{{.Names}}|{{.Status}}"], { encoding: "utf8", timeout: 30_000 });
  } catch (error) {
    return "ERR " + (error as Error).message;
  }
}

const telemetry = loadTelemetryMapping(process.cwd());
checks.push({ name: "telemetry_mapping_verified", ok: telemetry.verified, detail: telemetry.status });

const frontend = await http("http://127.0.0.1:8080/api/products");
checks.push({ name: "frontend_api", ok: frontend.status === 200, detail: frontend.status });

const prom = await http("http://127.0.0.1:9090/api/v1/rules");
checks.push({ name: "prometheus_rules", ok: prom.status === 200 && prom.body.includes("DemoHighErrorRate"), detail: prom.body.slice(0, 80) });

const am = await http("http://127.0.0.1:9093/-/ready");
checks.push({ name: "alertmanager_ready", ok: am.status === 200, detail: am.status });

const os = await http("http://127.0.0.1:9200/otel-logs*/_count");
checks.push({ name: "opensearch_logs", ok: os.status === 200, detail: os.body.slice(0, 60) });

const jaeger = await http("http://127.0.0.1:16686/jaeger/ui/api/services");
const jaegerJson = jaeger.status === 200 ? (JSON.parse(jaeger.body) as { data?: string[] }) : { data: [] };
checks.push({ name: "jaeger_services", ok: (jaegerJson.data?.length ?? 0) > 0, detail: jaegerJson.data?.slice(0, 5) });

const ps = dockerPs();
const required = ["product-catalog", "frontend", "checkout", "payment", "shipping", "quote", "otel-collector", "prometheus", "jaeger", "opensearch"];
const missing = required.filter((name) => !ps.includes("piops-demo-" + name + "-1"));
checks.push({ name: "containers_present", ok: missing.length === 0, detail: missing.length === 0 ? required.length : missing });

for (const check of checks) console.log((check.ok ? "[ok]   " : "[FAIL] ") + check.name + " -> " + JSON.stringify(check.detail));
const failed = checks.filter((c) => !c.ok);
console.log("summary: ok=" + (checks.length - failed.length) + " fail=" + failed.length);
if (failed.length > 0) process.exitCode = 1;
