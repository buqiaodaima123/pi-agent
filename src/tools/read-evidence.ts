import { int, obj, opt, str } from "@earendil-works/pi-schema";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import type { Evidence } from "../domain/evidence.js";
import { replyError, replyOk, toAgentResult } from "./contracts.js";

const parameters = obj({ evidenceId: str({ pattern: "^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$" }),
  offset: opt(int({ minimum: 0, maximum: 10_485_760 })) });

export function createReadEvidenceTool(load: (ids: readonly string[]) => Promise<Evidence[]>): AgentTool<typeof parameters, unknown> {
  return {
    name: "read_evidence", label: "复核已存证据",
    description: "按证据编号读取本次任务已经持久化的证据原文片段。从 offset=0 开始。只复核已有证据，不查询外部数据。",
    parameters,
    execute: async (_id, { evidenceId, offset = 0 }) => {
      const item = (await load([evidenceId]))[0];
      if (item === undefined) return toAgentResult(replyError("OUT_OF_SCOPE", "只能读取当前排查尝试的证据"));
      const content = JSON.stringify(item.facts);
      let end = Math.min(content.length, offset + 960);
      if (end < content.length && /[\uD800-\uDBFF]/u.test(content.charAt(end - 1))) end += 1;
      return toAgentResult(replyOk({ evidenceId, kind: item.kind, service: item.service, source: item.source,
        offset, chunk: content.slice(offset, end), nextOffset: end < content.length ? end : null, sourceTruncated: item.truncated }, [], end < content.length));
    },
  };
}
