import { obj, str, oneOf, opt, type Static } from "@earendil-works/pi-schema";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import type pg from "pg";
import { inspectDatabase, type BusinessDbView } from "../adapters/business-db.js";
import { saveEvidence } from "../evidence/store.js";
import { assertInScope, replyError, replyOk, toAgentResult } from "./contracts.js";
import type { ToolScope } from "./metrics.js";

export const databaseParameters = obj({
  service: str({ minLength: 1, maxLength: 100 }),
  view: oneOf(["schema", "locks", "connections"]),
  table: opt(str({ maxLength: 100 })),
});
export type DatabaseArgs = Static<typeof databaseParameters>;

export function createInspectDatabaseTool(deps: {
  pool: pg.Pool;
  businessPool: pg.Pool | null;
  allowedTables: readonly string[];
  scope: ToolScope;
}): AgentTool<typeof databaseParameters, unknown> {
  return {
    name: "inspect_database",
    label: "检查数据库状态",
    description: "只读检查业务库：schema（表结构）、locks（锁等待）、connections（连接分布）。不接受 SQL。",
    parameters: databaseParameters,
    execute: async (toolCallId, params: DatabaseArgs) => {
      try {
        assertInScope(params.service, deps.scope.allowedServices);
        if (deps.businessPool === null) return toAgentResult(replyError("DATA_NOT_READY", "业务库只读连接未配置"));
        const view: BusinessDbView = { view: params.view as BusinessDbView["view"], ...(params.table === undefined ? {} : { table: params.table }) };
        const result = await inspectDatabase(deps.businessPool, view, deps.allowedTables);
        const evidence = await saveEvidence(deps.pool, {
          runId: deps.scope.runId, attemptId: deps.scope.attemptId, toolCallId, tool: "inspect_database",
          kind: "database", service: params.service, environment: deps.scope.environment,
          observedAt: new Date().toISOString(), temporalScope: "current_only",
          source: { backend: "postgres", queryHash: "db:" + params.view },
          summary: params.view + " 返回 " + result.rows.length + " 行",
          facts: { view: params.view, rows: result.rows },
          truncated: result.truncated,
        });
        return toAgentResult(replyOk({ view: params.view, rows: result.rows }, [evidence.id], result.truncated));
      } catch (error) {
        const message = (error as Error).message;
        if (message.startsWith("OUT_OF_SCOPE")) return toAgentResult(replyError("OUT_OF_SCOPE", message));
        return toAgentResult(replyError("BACKEND_UNAVAILABLE", message, true));
      }
    },
  };
}
