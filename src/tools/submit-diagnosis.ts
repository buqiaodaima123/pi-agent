import { obj, str, type Static } from "@earendil-works/pi-schema";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import { validateDiagnosis, type Diagnosis, type DiagnosisContext } from "../domain/diagnosis.js";
import { replyError, replyOk, toAgentResult } from "./contracts.js";
import type { ToolScope } from "./metrics.js";

export const submitParameters = obj({ draftJson: str({ minLength: 2, maxLength: 20_000 }) });
export type SubmitArgs = Static<typeof submitParameters>;

/**
 * submit_diagnosis：只校验并登记草稿，不发送消息。
 * 结构或引用不合法时返回具体字段错误（isError），允许模型修正一次（由 runner 计数控制）。
 */
export function createSubmitDiagnosisTool(deps: {
  scope: ToolScope;
  buildContext: () => Promise<DiagnosisContext>;
  onSubmit: (diagnosis: Diagnosis) => void;
}): AgentTool<typeof submitParameters, unknown> {
  return {
    name: "submit_diagnosis",
    label: "提交诊断结论",
    description:
      "提交结构化诊断。draftJson 必须是 JSON 字符串，字段固定为：schemaVersion='1', verdict(diagnosed|inconclusive|no_anomaly), summary, affectedServices[], rootCause(null 或 {service,mechanism,explanation,evidenceIds}), findings[{statement,assessment:observed|inferred,evidenceIds}], alternatives[{explanation,disposition:possible|contradicted,evidenceIds}], missingEvidence[], nextActions[{action,rationale,evidenceIds,requiresHuman:true}]。mechanism 取值：dependency_unavailable|dependency_latency|database_lock|schema_code_mismatch|other。diagnosed 时 rootCause.evidenceIds 至少 2 条、覆盖两类不同 kind，且至少 1 条是运行时证据（log/metric/trace/database）；只有 deployment+code 时请判 inconclusive。不要添加 observations/window/confidence 等额外字段。",
    parameters: submitParameters,
    execute: async (_toolCallId, params: SubmitArgs) => {
      let parsed: unknown;
      try {
        parsed = JSON.parse(params.draftJson);
      } catch (error) {
        return toAgentResult(replyError("INVALID_ARGUMENT", "draftJson 不是合法 JSON：" + (error as Error).message));
      }
      const context = await deps.buildContext();
      const result = validateDiagnosis(parsed, context);
      if (!result.ok || result.diagnosis === null) {
        return toAgentResult(
          replyError(
            "INVALID_ARGUMENT",
            "诊断未通过校验：" + result.issues.map((issue) => issue.path + " " + issue.message).join("; ") +
              "。请按契约字段重新提交：verdict/rootCause/findings/alternatives/missingEvidence/nextActions，不要用 observations 等自定义字段。",
          ),
        );
      }
      deps.onSubmit(result.diagnosis);
      return toAgentResult(replyOk({ accepted: true, verdict: result.diagnosis.verdict }, []));
    },
  };
}
