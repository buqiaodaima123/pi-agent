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
    description: "提交结构化诊断（JSON 字符串）。会校验 verdict/证据引用/服务与时间一致性；不合法时返回字段级错误。",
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
            "诊断未通过校验：" + result.issues.map((issue) => issue.path + " " + issue.message).join("; "),
          ),
        );
      }
      deps.onSubmit(result.diagnosis);
      return toAgentResult(replyOk({ accepted: true, verdict: result.diagnosis.verdict }, []));
    },
  };
}
