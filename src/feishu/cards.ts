/** 飞书卡片（v1 结构，兼容性最好）：受理卡、结果卡、帮助卡。 */
export interface IncidentSummary {
  readonly incidentId: string;
  readonly service: string;
  readonly symptom: string;
  readonly windowMinutes: number;
  readonly runId: string | null;
}

function card(template: string, title: string, lines: string[]): unknown {
  return {
    config: { wide_screen_mode: true },
    header: { template, title: { tag: "plain_text", content: title } },
    elements: [{ tag: "div", text: { tag: "lark_md", content: lines.join("\n") } }],
  };
}

export function acceptedCard(incident: IncidentSummary): unknown {
  return card("blue", "已受理 · " + incident.service, [
    "**事件**：" + incident.incidentId.slice(0, 8),
    ...(incident.runId === null ? [] : ["**任务**：" + incident.runId.slice(0, 8) + "（可发送「取消 " + incident.runId.slice(0, 8) + "」）"]),
    "**服务**：" + incident.service,
    "**现象**：" + incident.symptom,
    "**窗口**：最近 " + incident.windowMinutes + " 分钟",
    "**状态**：排队中，完成后会在这里回复结论。",
  ]);
}

export function helpCard(): unknown {
  return card("grey", "PiOps 排查助手", [
    "**排查 <service> [最近N分钟]**：发起一次排查，默认 10 分钟",
    "**查询 <incidentId>**：查看已有结论",
    "**取消 <runId>**：取消排队中的任务",
    "示例：`排查 product-catalog`",
  ]);
}

export interface DiagnosisCardInput {
  readonly incidentId: string;
  readonly service: string;
  readonly verdict: string;
  readonly mechanism: string | null;
  readonly summary: string;
  readonly explanation: string | null;
  readonly evidenceCount: number;
  readonly durationSeconds: number | null;
  readonly costUsd: number | null;
  readonly errorCode: string | null;
}

export function resultCard(input: DiagnosisCardInput): unknown {
  if (input.errorCode !== null) {
    return card("red", "排查失败 · " + input.service, [
      "**事件**：" + input.incidentId.slice(0, 8),
      "**错误**：" + input.errorCode,
      "**下一步**：请人工查看 run 日志，或重新发起排查。",
    ]);
  }
  const template = input.verdict === "no_anomaly" ? "green" : input.verdict === "inconclusive" ? "grey" : "orange";
  const title = input.verdict === "no_anomaly" ? "未发现异常 · " + input.service : input.verdict === "inconclusive" ? "证据不足 · " + input.service : "已定位 · " + input.service;
  const lines = [
    "**结论**：" + input.verdict + (input.mechanism === null ? "" : " / " + input.mechanism),
    "**摘要**：" + input.summary,
  ];
  if (input.explanation !== null) lines.push("**根因**：" + input.explanation);
  lines.push("**证据**：" + input.evidenceCount + " 条 · **耗时**：" + (input.durationSeconds === null ? "-" : Math.round(input.durationSeconds) + "s") + " · **成本**：" + (input.costUsd === null ? "-" : "$" + input.costUsd.toFixed(4)));
  lines.push("**事件**：" + input.incidentId.slice(0, 8));
  return card(template, title, lines);
}
