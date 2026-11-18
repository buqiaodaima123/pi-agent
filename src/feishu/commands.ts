/** 飞书命令解析（规格 §11.3）：只认白名单内的少量命令，未知文本一律不动。 */
export type FeishuCommand =
  | { readonly kind: "diagnose"; readonly service: string; readonly windowMinutes: number }
  | { readonly kind: "query"; readonly incidentId: string }
  | { readonly kind: "cancel"; readonly runId: string }
  | { readonly kind: "followup"; readonly incidentId: string; readonly question: string }
  | { readonly kind: "help" }
  | { readonly kind: "unknown"; readonly text: string };

const MENTION = /@_user_\d+|@_all/g;
const UUID = "[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}";
const SHORT = "[0-9a-fA-F]{8}";
const ID = "(?:" + UUID + "|" + SHORT + ")";

export function normalizeText(raw: string): string {
  return raw.replace(MENTION, " ").replace(/\s+/g, " ").trim();
}

export function parseCommand(raw: string): FeishuCommand {
  const text = normalizeText(raw);
  if (text.length === 0) return { kind: "unknown", text };

  const diagnose = new RegExp("^(?:排查|检查|诊断|diagnose)\\s+([A-Za-z0-9_-]+)(?:\\s+最近\\s*(\\d{1,3})\\s*分钟)?$", "i").exec(text);
  if (diagnose !== null) {
    const service = diagnose[1] ?? "";
    const minutes = diagnose[2] === undefined ? 10 : Number(diagnose[2]);
    return { kind: "diagnose", service, windowMinutes: Math.min(Math.max(minutes, 1), 60) };
  }

  const query = new RegExp("^(?:查询|查|status)\\s+(" + ID + ")$", "i").exec(text);
  if (query !== null) return { kind: "query", incidentId: (query[1] ?? "").toLowerCase() };

  const cancel = new RegExp("^(?:取消|cancel)\\s+(" + ID + ")$", "i").exec(text);
  if (cancel !== null) return { kind: "cancel", runId: (cancel[1] ?? "").toLowerCase() };

  const followup = new RegExp("^(?:追问|followup)\\s+(" + ID + ")\\s+([\\s\\S]{1,500})$", "i").exec(text);
  if (followup !== null) {
    return { kind: "followup", incidentId: (followup[1] ?? "").toLowerCase(), question: (followup[2] ?? "").trim() };
  }

  if (/^(?:帮助|help|\\?|？)$/i.test(text)) return { kind: "help" };
  return { kind: "unknown", text };
}

export const HELP_TEXT = [
  "可用命令：",
  "• 排查 <service> [最近N分钟] — 发起一次排查，默认最近 10 分钟",
  "• 查询 <incidentId> — 查看某次排查的结论（支持 8 位短编号）",
  "• 追问 <incidentId> <问题> — 基于原事件再查一次",
  "• 取消 <runId> — 取消排队中的任务",
  "示例：排查 product-catalog",
].join("\n");
