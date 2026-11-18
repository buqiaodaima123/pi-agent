import { spawnSync, execFileSync } from "node:child_process";
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

/** G5 评测 runner：对每个 案例 × 方法 × 重复 跑一次 run-case，把结果写 jsonl。 */
const args = process.argv.slice(2);
function arg(name: string, fallback: string): string {
  const hit = args.find((a) => a.startsWith("--" + name + "="));
  return hit === undefined ? fallback : hit.slice(name.length + 3);
}
const cases = arg("cases", "T01,T03,T05,T07,T10").split(",").map((s) => s.trim()).filter(Boolean);
const methods = arg("methods", "agent,sop,no-code").split(",").map((s) => s.trim()).filter(Boolean);
const repeats = Number(arg("repeats", "1"));
const rootDir = resolve(process.cwd());
const stamp = new Date().toISOString().replace(/[:.]/g, "-");
const outFile = join(rootDir, "bench/results", "run-" + stamp + ".jsonl");

function gitRev(): string {
  try {
    return execFileSync("git", ["rev-parse", "--short", "HEAD"], { cwd: rootDir, encoding: "utf8" }).trim();
  } catch {
    return "unknown";
  }
}

interface RunCaseResult {
  case: string;
  expected: { verdict: string; mechanism: string | null };
  status: string;
  error: string | null;
  verdict: string | null;
  mechanism: string | null;
  summary: string | null;
  match: boolean;
  evidence: number;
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

const manifest = {
  startedAt: new Date().toISOString(),
  gitRev: gitRev(),
  model: process.env["LLM_MODEL"] ?? "unknown",
  provider: process.env["LLM_PROVIDER"] ?? "unknown",
  promptVersion: "piops-prompt-v1",
  cases,
  methods,
  repeats,
};
writeFileSync(join(rootDir, "bench/results", "manifest-" + stamp + ".json"), JSON.stringify(manifest, null, 2) + "\n", "utf8");

let line = 0;
for (let repeat = 1; repeat <= repeats; repeat += 1) {
  for (const method of methods) {
    for (const caseId of cases) {
      const started = Date.now();
      const proc = spawnSync("node", ["--import", "tsx", "scripts/run-case.ts", "--case", caseId, "--method", method], {
        cwd: rootDir,
        encoding: "utf8",
        timeout: 15 * 60_000,
        env: { ...process.env, BENCHMARK_MODE: process.env["BENCHMARK_MODE"] ?? "true" },
      });
      // 保存每次运行的完整输出，便于排查"准备失败"
      mkdirSync(join(rootDir, "bench/results/logs"), { recursive: true });
      writeFileSync(join(rootDir, "bench/results/logs", method + "-" + caseId + "-r" + repeat + ".log"), stdoutOf(proc), "utf8");
      // 每个案例结束后恢复环境（停掉的服务/开关/镜像），避免污染下一个案例
      spawnSync("node", ["--import", "tsx", "lab/controller.ts", "recover", "--case=" + caseId], {
        cwd: rootDir,
        encoding: "utf8",
        timeout: 5 * 60_000,
      });
      const stdout = proc.stdout ?? "";
      const parsed = parseResult(stdout);
      const record = {
        repeat,
        method,
        case: caseId,
        durationMs: Date.now() - started,
        exitCode: proc.status,
        ...(parsed ?? { status: "no_result", match: false }),
      };
      appendFileSync(outFile, JSON.stringify(record) + "\n");
      line += 1;
      console.log("[" + line + "] " + method + " " + caseId + " repeat=" + repeat + " -> " + (parsed?.status ?? "no_result") + " match=" + String(parsed?.match ?? false));
    }
  }
}
console.log("results:", outFile);
