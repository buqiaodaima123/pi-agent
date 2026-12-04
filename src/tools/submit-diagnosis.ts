import { obj, str, type Static } from "@earendil-works/pi-schema";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import { summarizeDiagnosisReview, validateDiagnosis, type Diagnosis, type DiagnosisContext } from "../domain/diagnosis.js";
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
  onReview?: (callId: string, review: ReturnType<typeof summarizeDiagnosisReview>) => Promise<void>;
}): AgentTool<typeof submitParameters, unknown> {
  return {
    name: "submit_diagnosis",
    label: "提交诊断结论",
    description:
      "提交结构化诊断。draftJson 是 JSON 字符串：schemaVersion='1', verdict(diagnosed|inconclusive|no_anomaly), summary, affectedServices[], rootCause(null 或 {hypothesisId,service,mechanism,explanation,evidenceIds}), findings[{statement,assessment:observed|inferred,evidenceIds}], alternatives[{explanation,disposition:possible|contradicted,evidenceIds}], missingEvidence[], nextActions[{action,rationale,evidenceIds,requiresHuman:true}]。若有假设管理工具，diagnosed 必须填写当前假设的 hypothesisId。证据不足时提交 inconclusive。",
    parameters: submitParameters,
    execute: async (_toolCallId, params: SubmitArgs) => {
      let parsed: unknown;
      try {
        parsed = JSON.parse(params.draftJson);
      } catch (error) {
        await deps.onReview?.(_toolCallId, summarizeDiagnosisReview(null));
        return toAgentResult(replyError("INVALID_ARGUMENT", "draftJson 不是合法 JSON：" + (error as Error).message));
      }
      const context = await deps.buildContext();
      const result = validateDiagnosis(parsed, context);
      await deps.onReview?.(_toolCallId, summarizeDiagnosisReview(parsed, result));
      if (!result.ok || result.diagnosis === null) {
        return toAgentResult(
          replyError(
            "INVALID_ARGUMENT",
            "诊断未通过校验：" + result.issues.map((issue) => issue.path + " " + issue.message).join("; ") +
              "。请按契约修正。",
          ),
        );
      }
      deps.onSubmit(result.diagnosis);
      return toAgentResult(replyOk({ accepted: true, verdict: result.diagnosis.verdict }, []));
    },
  };
}
