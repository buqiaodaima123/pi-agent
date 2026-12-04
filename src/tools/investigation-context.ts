import { obj, oneOf, str } from "@earendil-works/pi-schema";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import type pg from "pg";
import { assertInScope, replyError, replyOk, toAgentResult } from "./contracts.js";
import type { ToolScope } from "./metrics.js";

export const RUNBOOKS = {
  errors: ["先确认错误是否集中在同一路径或依赖", "用调用链与错误日志区分调用方和下游", "对照故障时段的部署版本"],
  latency: ["用调用链识别关键路径", "比较服务自身耗时与等待下游的耗时", "查找相同时间窗内的延迟变化和锁等待"],
  database: ["区分查询失败、结构不匹配和锁等待", "从运行日志确认错误再检查允许读取的结构或状态", "核对事故时段的部署记录"],
} as const;

const parameters = obj({ service: str({ minLength: 1, maxLength: 100 }), topic: oneOf(["errors", "latency", "database"]) });

export function createInvestigationContextTool(deps: {
  pool: pg.Pool;
  scope: ToolScope;
  topology: Readonly<Record<string, readonly string[]>>;
  history: boolean;
}): AgentTool<typeof parameters, unknown> {
  return {
    name: "get_investigation_context",
    label: "查询排查手册和服务依赖",
    description: "返回服务的已登记依赖、排查手册和同服务已结案历史摘要。它们用于选择查询，不能作为本次故障的引用证据。",
    parameters,
    execute: async (_id, { service, topic }) => {
      try {
        assertInScope(service, deps.scope.allowedServices);
        const history = deps.history ? await deps.pool.query(
          `SELECT i.id AS incident_id, i.starts_at,
                  d.payload->>'verdict' AS verdict, left(d.payload->>'summary', 320) AS summary
           FROM incidents i
           JOIN LATERAL (
             SELECT d.payload FROM analysis_runs r JOIN diagnoses d ON d.run_id = r.id
             WHERE r.incident_id = i.id AND d.created_at < $3 ORDER BY r.sequence DESC LIMIT 1
           ) d ON true
           WHERE i.environment = $1 AND i.service = $2 AND i.source <> 'benchmark'
             AND i.external_status = 'resolved' AND i.resolved_at < $3
           ORDER BY i.starts_at DESC LIMIT 3`, [deps.scope.environment, service, deps.scope.window.start],
        ) : null;
        return toAgentResult(replyOk({
          dependencies: (deps.topology[service] ?? []).filter((name) => deps.scope.allowedServices.includes(name)),
          runbook: RUNBOOKS[topic],
          historicalHints: history?.rows ?? [],
          note: "排查线索。请查询本次时间窗的数据再下结论。",
        }, []));
      } catch (error) {
        const message = (error as Error).message;
        return toAgentResult(message.startsWith("OUT_OF_SCOPE") ? replyError("OUT_OF_SCOPE", message) :
          replyError("BACKEND_UNAVAILABLE", "排查上下文暂不可用", true));
      }
    },
  };
}
