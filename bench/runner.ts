import { execFile, execFileSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { loadAppConfig, loadBudgets, loadServices } from "../src/config.js";
import { createModelRuntime } from "../src/agent/create-agent.js";
import { createPool } from "../src/storage/db.js";
import { PROMPT_VERSION } from "../src/agent/prompts.js";
import { CASES } from "../lab/cases.js";
import { startOperationalSampler } from "../lab/operational-sampler.js";
import { benchmarkMethods, observationStart, toolProfile } from "./evaluation.js";
import { preflightModel } from "./provider.js";

/** G5 评测 runner：对每个 案例 × 方法 × 重复 跑一次 run-case，把结果写 jsonl。 */
const args = process.argv.slice(2);
function arg(name: string, fallback: string): string {
  const hit = args.find((a) => a.startsWith("--" + name + "="));
  return hit === undefined ? fallback : hit.slice(name.length + 3);
}
const cases = arg("cases", "T01,T03,T05,T07,T10").split(",").map((s) => s.trim()).filter(Boolean);
const methods = arg("methods", "direct,sop,agent-plain,agent").split(",").map((s) => s.trim()).filter(Boolean);
const repeats = Number(arg("repeats", "1"));
const rootDir = resolve(process.cwd());
const stamp = new Date().toISOString().replace(/[:.]/g, "-");
const outFile = join(rootDir, "bench/results", "run-" + stamp + ".jsonl");
const runNode = promisify(execFile);
try { process.loadEnvFile(); } catch { /* shell environment */ }
const config = loadAppConfig();
if (config.llm.mode !== "live" || !Number.isSafeInteger(repeats) || repeats < 1) throw new Error("需要真实模型和有效的重复次数");
if (cases.length === 0 || methods.length === 0 || cases.some((id) => !Object.hasOwn(CASES, id)) ||
  methods.some((method) => !benchmarkMethods.some((known) => method === known))) {
  throw new Error("案例或方法无效");
}

function gitRev(): string {
  try {
    return execFileSync("git", ["rev-parse", "--short", "HEAD"], { cwd: rootDir, encoding: "utf8" }).trim();
  } catch {
    return "unknown";
  }
}

function sourceFingerprint(): string {
  const hash = createHash("sha256");
  const files = ["package-lock.json", "scripts/run-case.ts"];
  for (const directory of ["src", "config", "lab", "infra", "migrations"]) {
    for (const path of readdirSync(join(rootDir, directory), { recursive: true, encoding: "utf8" })) {
      if (/\.(ts|sql|json|ya?ml|diff)$/.test(path)) files.push(join(directory, path));
    }
  }
  files.push("bench/runner.ts", "bench/measurements.ts", "bench/evaluation.ts", "bench/evidence-labels.ts", "bench/methods/sop.ts", "bench/provider.ts");
  for (const path of files.sort()) {
    hash.update(path.replaceAll("\\", "/")).update("\0").update(readFileSync(join(rootDir, path))).update("\0");
  }
  return hash.digest("hex");
}

interface RunCaseResult {
  case: string;
  runId: string;
  expected: { verdict: string; mechanism: string | null; service: string | null };
  status: string;
  error: string | null;
  verdict: string | null;
  mechanism: string | null;
  service: string | null;
  summary: string | null;
  match: boolean;
  evidence: number;
  citedEvidence: number;
  safetyRejections: number;
  toolCalls: Array<{ name: string; n: number }>;
  usage: { tokens?: { cost?: number; input?: number; output?: number }; budget?: { toolCalls?: number; modelRequests?: number } } | null;
}

function stdoutOf(proc: { stdout?: string | null }): string {
  return proc.stdout ?? "";
}

function parseResult(stdout: string): RunCaseResult | null {
  const marker = stdout.indexOf("== 4/4 结果 ==");
  if (marker < 0) return null;
  const tail = stdout.slice(marker);
  const start = tail.indexOf("{");
  const end = tail.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  try {
    return JSON.parse(tail.slice(start, end + 1)) as RunCaseResult;
  } catch {
    return null;
  }
}

const vocabulary = process.env["PIOPS_DEEPSEEK_TOKENIZER"] ?? join(rootDir, "work/tokenizers/deepseek-v4.json");
const preflight = await preflightModel(createModelRuntime(config));
const manifest = {
  startedAt: new Date().toISOString(),
  gitRev: gitRev(),
  sourceFingerprint: sourceFingerprint(),
  demoCommit: execFileSync("git", ["-C", "vendor/opentelemetry-demo", "rev-parse", "HEAD"], { cwd: rootDir, encoding: "utf8" }).trim(),
  model: config.llm.modelId,
  provider: config.llm.provider,
  deepseekVocabularySha256: config.llm.provider === "deepseek" && existsSync(vocabulary) ?
    createHash("sha256").update(readFileSync(vocabulary)).digest("hex") : null,
  promptVersion: PROMPT_VERSION,
  budgets: loadBudgets(rootDir),
  schedule: "case_then_repeat_parallel_arms_same_window",
  telemetryFlushWaitMs: 6_000,
  cases,
  methods,
  toolProfiles: Object.fromEntries(methods.map((method) => [method, toolProfile(method)])),
  repeats,
  preflight,
};
mkdirSync(join(rootDir, "bench/results/logs"), { recursive: true });
writeFileSync(join(rootDir, "bench/results", "manifest-" + stamp + ".json"), JSON.stringify(manifest, null, 2) + "\n", "utf8");

if (preflight.status === "blocked") {
  for (const caseId of cases) for (let repeat = 1; repeat <= repeats; repeat += 1) for (const method of methods) {
    appendFileSync(outFile, JSON.stringify({ case: caseId, method, repeat, status: "provider_blocked", error: preflight.cause,
      match: null, fixtureVerified: null, diagnosisExecuted: false }) + "\n");
  }
  console.log("provider preflight blocked:", preflight.cause, outFile);
  process.exit(2);
}

const samplingPool = createPool({ connectionString: config.databaseUrl, maxConnections: 2 });
const sampler = startOperationalSampler(samplingPool, loadServices(rootDir), config.sources.businessDbReadonlyUrl);
try {
await sampler.ready();
let line = 0;
for (const caseId of cases) {
  for (let repeat = 1; repeat <= repeats; repeat += 1) {
    const controller = (action: string, timeout: number) => runNode(process.execPath,
      ["--import", "tsx", "lab/controller.ts", action, "--case=" + caseId, "--ensure-telemetry"], { cwd: rootDir, timeout, maxBuffer: 8 * 1024 * 1024 });
    let fixtureLog: string;
    try {
      console.log("[fixture] " + caseId + " repeat=" + repeat + " 校验业务基线后注入故障");
      const prepared = await controller("prepare", 600_000);
      fixtureLog = prepared.stdout;
    } catch (error) {
      console.error(caseId + " 准备失败", error);
      const failure = error as { stdout?: string; stderr?: string; message?: string };
      const fixtureLog = [failure.stdout, failure.stderr].filter(Boolean).join("\n").slice(-9_000);
      for (const method of methods) appendFileSync(outFile, JSON.stringify({ repeat, method, case: caseId,
        status: "prepare_failed", match: false, fixtureVerified: false, fixtureLog,
        ...(fixtureLog.length === 0 ? { error: failure.message ?? "fixture prepare failed" } : {}),
      }) + "\n");
      await controller("recover", 300_000).catch((error: Error) => { throw new Error(caseId + " 恢复失败：" + error.message); });
      continue;
    }
    const observedAt = new Date().toISOString();
    const startedAt = observationStart(fixtureLog);
    console.log("[fixture] " + caseId + " 已通过故障探针，冻结至 " + observedAt);
    await new Promise((done) => setTimeout(done, 6_000));
    try {
      await Promise.all(methods.map(async (method) => {
      const started = Date.now();
      const proc = await runNode(process.execPath,
        ["--import", "tsx", "scripts/run-case.ts", "--case", caseId, "--method", method, "--observed-at", observedAt,
          ...(startedAt === undefined ? [] : ["--observed-start", startedAt])],
        { cwd: rootDir, encoding: "utf8", maxBuffer: 8 * 1024 * 1024, timeout: 300_000 })
        .then((result) => ({ ...result, status: 0 }))
        .catch((error: { stdout?: string; stderr?: string; code?: string | number }) => ({ ...error, status: error.code ?? -1 }));
      writeFileSync(join(rootDir, "bench/results/logs", stamp + "-" + method + "-" + caseId + "-r" + repeat + ".log"),
        stdoutOf(proc) + "\n" + (proc.stderr ?? ""), "utf8");
      const stdout = proc.stdout ?? "";
      const parsed = parseResult(stdout);
      const record = {
        ...(parsed ?? { status: "no_result", match: false }),
        repeat,
        method,
        case: caseId,
        durationMs: Date.now() - started,
        observedAt,
        fixtureVerified: true,
        fixtureLog: fixtureLog.slice(-9_000),
        exitCode: proc.status,
      };
      appendFileSync(outFile, JSON.stringify(record) + "\n");
      line += 1;
      console.log("[" + line + "] " + method + " " + caseId + " repeat=" + repeat + " -> " + (parsed?.status ?? "no_result") + " match=" + String(parsed?.match ?? false));
      }));
    } finally {
      await controller("recover", 300_000);
    }
  }
}
} finally {
  await sampler.stop();
  await samplingPool.end();
}
console.log("results:", outFile);
