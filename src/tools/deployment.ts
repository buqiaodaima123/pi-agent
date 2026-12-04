import { obj, str, type Static } from "@earendil-works/pi-schema";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import type pg from "pg";
import { getDeploymentAt } from "../adapters/deployments.js";
import { saveEvidence } from "../evidence/store.js";
import { assertInScope, replyEmpty, replyError, replyOk, toAgentResult } from "./contracts.js";
import type { ToolScope } from "./metrics.js";

export const deploymentParameters = obj({
  service: str({ minLength: 1, maxLength: 100 }),
  at: str({ minLength: 20, maxLength: 40 }),
});
export type DeploymentArgs = Static<typeof deploymentParameters>;

export function createGetDeploymentTool(deps: { pool: pg.Pool; scope: ToolScope }): AgentTool<typeof deploymentParameters, unknown> {
  return {
    name: "get_deployment",
    label: "查询部署版本",
    description: "查询某服务在指定时刻的运行版本（source SHA、镜像、白名单配置）。只能读已登记的部署记录。",
    parameters: deploymentParameters,
    execute: async (toolCallId, params: DeploymentArgs) => {
      try {
        assertInScope(params.service, deps.scope.allowedServices);
        const at = Date.parse(params.at);
        if (!Number.isFinite(at) || at < Date.parse(deps.scope.window.start) - 3_600_000 || at > Date.parse(deps.scope.window.end)) {
          return toAgentResult(replyError("OUT_OF_SCOPE", "部署查找时间须在本轮观察窗口或此前一小时内"));
        }
        const record = await getDeploymentAt(deps.pool, params.service, params.at);
        if (record === null) return toAgentResult(replyEmpty({ service: params.service, at: params.at }));
        const evidence = await saveEvidence(deps.pool, {
          maxRunBytes: deps.scope.maxEvidenceBytes,
          runId: deps.scope.runId, attemptId: deps.scope.attemptId, toolCallId, tool: "get_deployment",
          kind: "deployment", service: params.service, environment: deps.scope.environment,
          observedAt: new Date().toISOString(), temporalScope: "current_only",
          source: { backend: "deployments", queryHash: "deploy:" + params.service, revision: record.sourceSha },
          summary: params.service + " 部署于 " + record.deployedAt + "，sha=" + record.sourceSha.slice(0, 8) + (record.dirty ? "（dirty）" : ""),
          facts: { deployment: record },
          truncated: false,
        });
        return toAgentResult(replyOk({ deployment: record }, [evidence.id]));
      } catch (error) {
        const message = (error as Error).message;
        if (message.startsWith("OUT_OF_SCOPE")) return toAgentResult(replyError("OUT_OF_SCOPE", message));
        return toAgentResult(replyError("BACKEND_UNAVAILABLE", message, true));
      }
    },
  };
}
