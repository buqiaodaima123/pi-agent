import { obj, str, oneOf, opt, type Static } from "@earendil-works/pi-schema";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import type pg from "pg";
import { inspectDatabase, type BusinessDbView } from "../adapters/business-db.js";
import { saveEvidence } from "../evidence/store.js";
import { operationalSamples } from "../evidence/operational-samples.js";
import { assertInScope, assertWindow, queryError, replyEmpty, replyError, replyOk, toAgentResult } from "./contracts.js";
import type { ToolScope } from "./metrics.js";

export const databaseParameters = obj({
  service: str({ minLength: 1, maxLength: 100 }),
  view: oneOf(["schema", "locks", "connections"]),
  table: opt(str({ maxLength: 100 })),
  start: opt(str({ minLength: 20, maxLength: 40 })),
  end: opt(str({ minLength: 20, maxLength: 40 })),
});
export type DatabaseArgs = Static<typeof databaseParameters>;

export function createInspectDatabaseTool(deps: {
  pool: pg.Pool;
  businessPool: pg.Pool | null;
  allowedTables: readonly string[];
  allowedTablesByService?: Readonly<Record<string, readonly string[]>>;
  onHistoricalTrace?: (traceId: string, service: string) => void;
  scope: ToolScope;
}): AgentTool<typeof databaseParameters, unknown> {
  return {
    name: "inspect_database",
    label: "检查数据库状态",
    description: "只读检查业务库：schema（表结构）、locks（等待事务、阻塞事务、脱敏操作类型）、connections（连接分布）。locks 同时提供 start/end 可查窗口内已有的历史采样，省略则查询当前。未采样与有采样、无阻塞分别返回。不接受 SQL。",
    parameters: databaseParameters,
    execute: async (toolCallId, params: DatabaseArgs) => {
      try {
        assertInScope(params.service, deps.scope.allowedServices);
        const history = params.start !== undefined || params.end !== undefined;
        if (history && (params.view !== "locks" || params.start === undefined || params.end === undefined)) {
          throw new Error("INVALID_ARGUMENT: 仅 locks 支持同时指定 start/end");
        }
        const window = history ? { start: params.start!, end: params.end! } : undefined;
        if (window) assertWindow(window.start, window.end, deps.scope.window);
        if (!window && deps.businessPool === null) return toAgentResult(replyError("DATA_NOT_READY", "业务库只读连接未配置"));
        const authorized = deps.allowedTablesByService === undefined ? deps.allowedTables : deps.allowedTablesByService[params.service] ?? [];
        if (authorized.length === 0) throw new Error("OUT_OF_SCOPE: 该服务没有授权的数据库表");
        const tables = params.table === undefined ? authorized : authorized.filter((table) => table === params.table);
        if (params.view === "locks" && tables.length === 0) throw new Error("OUT_OF_SCOPE: 没有授权的锁检查表");
        const view: BusinessDbView = { view: params.view as BusinessDbView["view"], ...(params.table === undefined ? {} : { table: params.table }) };
        const samples = window ? await operationalSamples(deps.pool, deps.scope.environment, params.service, "postgres_locks", window) : null;
        if (samples?.samples.length === 0) return toAgentResult(replyError("DATA_NOT_READY", "该服务在窗口内没有 PostgreSQL 锁采样"));
        const rows = samples?.samples.flatMap((sample) =>
          ((sample.rows ?? []) as { relation?: string; relation_schema?: string; waiting_application?: string; waiting_trace_id?: string }[])
            .filter((row) => tables.includes(row.relation_schema + "." + row.relation)).map((row) => ({ ...row, at: sample.at })));
        const result = rows ? { rows: rows.slice(-50), truncated: samples!.truncated || rows.length > 50 } :
          await inspectDatabase(deps.businessPool!, view, authorized);
        if (params.view === "locks" && result.rows.length === 0) return toAgentResult(replyEmpty({
          view: "locks", rows: [], sampledPoints: samples?.samples.length ?? 1, meaning: "观测时点未见授权表阻塞，不代表整个窗口无异常",
        }));
        const evidence = await saveEvidence(deps.pool, {
          maxRunBytes: deps.scope.maxEvidenceBytes,
          runId: deps.scope.runId, attemptId: deps.scope.attemptId, toolCallId, tool: "inspect_database",
          kind: "database", service: params.service, environment: deps.scope.environment,
          observedAt: new Date().toISOString(), temporalScope: window ? "incident_window" : "current_only", window,
          source: { backend: "postgres", queryHash: "db:" + params.view + ":" + (params.table ?? "*") + ":" + (window ? "sampled" : "current") },
          summary: params.view + " 返回 " + result.rows.length + " 行",
          facts: { view: params.view, rows: result.rows, sampledPoints: samples?.samples.length },
          truncated: result.truncated,
        });
        if (window && rows) for (const row of rows.slice(-50)) {
          if (row.waiting_application === params.service && row.waiting_trace_id && /^[0-9a-f]{32}$/.test(row.waiting_trace_id)) {
            deps.onHistoricalTrace?.(row.waiting_trace_id, params.service);
          }
        }
        const visible = params.view === "locks" ? result.rows.slice(-10) : result.rows;
        return toAgentResult(replyOk({ view: params.view, rows: visible, sampledPoints: samples?.samples.length },
          [evidence.id], result.truncated || result.rows.length > visible.length));
      } catch (error) {
        return toAgentResult(queryError(error));
      }
    },
  };
}
