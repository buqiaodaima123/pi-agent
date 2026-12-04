import type pg from "pg";
import { loadAppConfig, loadBudgets, loadServices, loadTelemetryMapping, describeCapabilities, type AppConfig } from "./config.js";
import { createPool } from "./storage/db.js";
import { claimNextRun, heartbeat, isCancelRequested, reapStaleRuns, type ClaimedRun } from "./queue/claim.js";
import { runDiagnosis } from "./agent/runner.js";

export interface WorkerOptions {
  readonly pool: pg.Pool;
  readonly config: AppConfig;
  readonly rootDir: string;
  readonly signal: AbortSignal;
}

const MAX_ATTEMPTS = 2;

/** 失败终态：只有仍持有 lease 时才允许写（防止旧 Worker 覆盖新结果）。 */
async function failRun(pool: pg.Pool, run: ClaimedRun, code: string, message: string): Promise<void> {
  await pool.query(
    `UPDATE analysis_runs
        SET status = CASE WHEN attempt_count >= $4 THEN 'failed' ELSE 'failed' END,
            finished_at = now(), lease_token = NULL, error_code = $3
      WHERE id = $1 AND lease_token = $2 AND status = 'running'`,
    [run.runId, run.leaseToken, code, MAX_ATTEMPTS],
  );
  await pool.query(
    "UPDATE run_attempts SET status = 'failed', finished_at = now() WHERE id = $1",
    [run.attemptId],
  );
  console.error("[worker] run " + run.runId + " failed: " + code + " " + message);
}

export async function runWorker(options: WorkerOptions): Promise<void> {
  const { pool, config, rootDir, signal } = options;
  const services = loadServices(rootDir);
  const budgets = loadBudgets(rootDir);
  const mapping = loadTelemetryMapping(rootDir);
  const capabilities = describeCapabilities(config, services, mapping);

  if (config.llm.mode !== "live" || !capabilities.modelConfigured) {
    console.error("[worker] LLM_MODE=" + config.llm.mode + "、modelConfigured=" + capabilities.modelConfigured + "：不领取任务，避免用假模型产出诊断。");
    return;
  }

  const workerId = "worker-" + process.pid;
  console.error("[worker] started " + workerId + " concurrency=" + config.workerConcurrency);

  while (!signal.aborted) {
    try {
      await reapStaleRuns(pool, { maxAttempts: budgets.queue.maxAttempts });
      const run = await claimNextRun(pool, {
        workerId,
        leaseSeconds: budgets.queue.leaseSeconds,
        deadlineSeconds: budgets.run.deadlineSeconds,
        maxAttempts: budgets.queue.maxAttempts,
        excludeBenchmark: true,
      });
      if (run === null) {
        await sleep(2_000, signal);
        continue;
      }
      console.error("[worker] claimed run " + run.runId + " attempt=" + run.attemptNumber);
      if (await isCancelRequested(pool, run.runId)) {
        await pool.query("UPDATE analysis_runs SET status='cancelled', finished_at=now(), lease_token=NULL WHERE id=$1 AND lease_token=$2", [run.runId, run.leaseToken]);
        continue;
      }
      try {
        await runDiagnosis({ pool, config, services, budgets, mapping, rootDir }, run);
        console.error("[worker] run " + run.runId + " completed");
      } catch (error) {
        const message = (error as Error).message;
        await failRun(pool, run, message.startsWith("OUTPUT_INVALID") ? "OUTPUT_INVALID" : "RUN_ERROR", message);
      }
    } catch (error) {
      console.error("[worker] loop error: " + (error as Error).message);
      await sleep(3_000, signal);
    }
  }
  console.error("[worker] stopped");
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    signal.addEventListener("abort", () => {
      clearTimeout(timer);
      resolve();
    }, { once: true });
  });
}

export { createPool as createWorkerPool, heartbeat };
