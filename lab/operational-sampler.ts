import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type pg from "pg";
import { createBusinessDbPool, inspectDatabase } from "../src/adapters/business-db.js";
import type { ServicesConfig } from "../src/config.js";

const command = promisify(execFile);

export function startOperationalSampler(pool: pg.Pool, services: ServicesConfig, readonlyDatabaseUrl: string | null) {
  const business = readonlyDatabaseUrl === null ? null : createBusinessDbPool(readonlyDatabaseUrl);
  const registered = new Set(services.services.map(({ id }) => id));
  const owners = new Map<string, string[]>();
  for (const service of services.services) if (service.allowedDatabaseTables?.length) owners.set(service.id, [...service.allowedDatabaseTables]);
  async function capture() {
    const snapshot = async (service: string, source: string, payload: unknown, observedAt: string) => pool.query(
      `INSERT INTO operational_samples(environment,service,source,observed_at,payload) VALUES ('lab',$1,$2,$3,$4) ON CONFLICT DO NOTHING`,
      [service, source, observedAt, JSON.stringify(payload)]);
    const runtime = async () => {
      const { stdout } = await command("docker", ["ps", "-aq", "--filter", "label=com.docker.compose.project=piops-demo"], { timeout: 4_000 });
      const ids = stdout.trim().split(/\s+/).filter((id) => /^[a-f0-9]{12,64}$/.test(id));
      if (ids.length === 0) return;
      // Only request the state and Compose service label; configuration and environment are never collected.
      const { stdout: inspected } = await command("docker", ["inspect", "--format", '{{index .Config.Labels "com.docker.compose.service"}} {{.Id}} {{json .State}}', ...ids], { timeout: 4_000 });
      const observedAt = new Date().toISOString();
      const instances = new Map<string, Record<string, unknown>[]>();
      for (const line of inspected.trim().split(/\r?\n/)) {
        const match = /^(\S+) ([0-9a-f]+) (\{.*\})$/.exec(line);
        if (!match || !registered.has(match[1]!)) continue;
        const state = JSON.parse(match[3]!) as { Status: string; Running: boolean; ExitCode: number; OOMKilled: boolean; StartedAt: string; FinishedAt: string; Health?: { Status: string } };
        const collected = instances.get(match[1]!) ?? [];
        collected.push({ instance: match[2]!.slice(0, 12), state: state.Status,
          running: state.Running, exitCode: state.ExitCode, oomKilled: state.OOMKilled, health: state.Health?.Status ?? null,
          startedAt: state.StartedAt, finishedAt: state.FinishedAt });
        instances.set(match[1]!, collected);
      }
      for (const [service, collected] of instances) await snapshot(service, "docker_runtime", { instances: collected }, observedAt);
    };
    const locks = async () => {
      if (business === null) return;
      for (const [service, tables] of owners) {
        const { rows } = await inspectDatabase(business, { view: "locks" }, tables);
        await snapshot(service, "postgres_locks", { rows }, new Date().toISOString());
      }
    };
    const results = await Promise.allSettled([runtime(), locks()]);
    for (const result of results) if (result.status === "rejected") console.warn("operational sampler:", (result.reason as Error).message.slice(0, 180));
  }
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let pending: Promise<void>;
  const tick = () => {
    pending = capture().finally(() => { if (!stopped) timer = setTimeout(tick, 2_000); });
  };
  tick();
  return { ready: () => pending, async stop() { stopped = true; clearTimeout(timer); await pending; await business?.end(); } };
}
