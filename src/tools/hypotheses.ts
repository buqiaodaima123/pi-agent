import { arr, lit, obj, oneOf, str, union } from "@earendil-works/pi-schema";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import { MECHANISMS } from "../domain/diagnosis.js";
import { hypothesisStatus, type HypothesisChange } from "../domain/investigation.js";
import type { Evidence } from "../domain/evidence.js";
import type { Investigation } from "../storage/investigation.js";
import { replyError, replyOk, toAgentResult } from "./contracts.js";

const id = str({ pattern: "^H[1-6]$" });
const evidenceId = str({ pattern: "^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$" });
const claim = str({ minLength: 3, maxLength: 220 });
const reason = str({ minLength: 3, maxLength: 200 });
function parameters(evidenceAware: boolean) { return obj({ changes: arr(union([
  obj({ action: lit("create"), service: str({ minLength: 1, maxLength: 100 }), mechanism: oneOf(MECHANISMS), claim }),
  obj({ action: lit("revise"), id, claim, reason }),
  obj({ action: lit("assess"), id, evidenceId, relation: oneOf(evidenceAware ? ["supports", "refutes", "context", "irrelevant", "undetermined"] as const :
    ["supports", "refutes", "context"] as const), reason }),
  obj({ action: lit("exclude"), id, reason }),
  obj({ action: lit("resolve_refutation"), id, evidenceId, resolutionEvidenceId: evidenceId, reason }),
]), { minItems: 1, maxItems: 8 }) }); }

export const HYPOTHESIS_TOOL = "manage_hypotheses";
export function createHypothesisTool(investigation: Investigation,
  loadEvidence: (ids: readonly string[]) => Promise<Evidence[]>, evidenceAware = false): AgentTool<ReturnType<typeof parameters>, unknown> {
  return {
    name: HYPOTHESIS_TOOL, label: "更新诊断假设",
    description: "批量创建、修订、关联证据、排除假设。创建后系统分配 H1 等编号。assess 可将同次排查的证据用于新假设。context 表示只提供背景。resolve_refutation 需给出更新的独立直接证据。可以在一个批次先记录反证再排除候选。" +
      (evidenceAware ? " irrelevant 表示无关，undetermined 表示暂无法判断且仍待审核。不得把已有反证改成背景或无关。" : ""),
    parameters: parameters(evidenceAware),
    execute: async (_id, { changes }) => {
      const input: readonly HypothesisChange[] = changes;
      const ids = [...new Set(input.flatMap((change) => change.action === "assess" ? [change.evidenceId] :
        change.action === "resolve_refutation" ? [change.evidenceId, change.resolutionEvidenceId] : []))];
      try {
        const evidence = await loadEvidence(ids);
        await investigation.update(input, evidence);
        return toAgentResult(replyOk({ hypotheses: investigation.snapshot().hypotheses.map((item) => ({
          id: item.id, service: item.service, mechanism: item.mechanism, status: hypothesisStatus(item),
        })) }, []));
      } catch (error) {
        return toAgentResult(replyError("INVALID_ARGUMENT", (error as Error).message));
      }
    },
  };
}

/** Add diagnostic intent to each I/O tool's schema. Existing adapters keep their argument contracts. */
export function withProbeIntent(tool: AgentTool<any>): AgentTool<any> {
  const schema = tool.parameters as { properties: Record<string, unknown>; required?: string[] };
  const verification = obj({ hypothesisId: id, verificationQuestion: str({ minLength: 3, maxLength: 180 }) });
  const additions = (verification as typeof schema).properties;
  return {
    ...tool,
    description: tool.description + "。提供要验证的假设编号和具体问题。",
    parameters: { ...schema, properties: { ...schema.properties, ...additions },
      required: [...(schema.required ?? []), "hypothesisId", "verificationQuestion"] },
    execute: (callId, { hypothesisId: _hypothesisId, verificationQuestion: _question, ...args }, signal, update) =>
      tool.execute(callId, args, signal, update),
  };
}
