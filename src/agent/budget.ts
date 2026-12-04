/** 运行预算（规格 §9.5）：工具、提交、模型请求都有硬上限，超限由代码拒绝，不靠提示词自觉。 */
export interface BudgetLimits {
  readonly maxToolCalls: number;
  readonly maxSubmissions: number;
  readonly maxModelRequests: number;
}

export class BudgetExceededError extends Error {
  readonly code: "TOOL_BUDGET" | "SUBMISSION_BUDGET" | "MODEL_BUDGET";
  constructor(code: BudgetExceededError["code"], message: string) {
    super(message);
    this.name = "BudgetExceededError";
    this.code = code;
  }
}

export class RunBudget {
  private toolCalls = 0;
  private submissions = 0;
  private modelRequests = 0;

  constructor(private readonly limits: BudgetLimits) {}

  consumeTool(toolName: string): void {
    // 规格 §9.5：数据工具 16 次之外，另保留 2 次结果提交/修正
    if (toolName === "submit_diagnosis") {
      if (this.submissions >= this.limits.maxSubmissions) {
        throw new BudgetExceededError(
          "SUBMISSION_BUDGET",
          "BUDGET_EXCEEDED: submit_diagnosis 已调用 " + this.limits.maxSubmissions + " 次，不再接受新草稿；请直接结束",
        );
      }
      this.submissions += 1;
      return;
    }
    if (this.toolCalls >= this.limits.maxToolCalls) {
      throw new BudgetExceededError("TOOL_BUDGET", "BUDGET_EXCEEDED: 数据工具调用已达上限 " + this.limits.maxToolCalls + "，请基于已有证据直接提交诊断");
    }
    this.toolCalls += 1;
  }

  onTurnStart(): boolean {
    if (this.modelRequests >= this.limits.maxModelRequests) return false;
    this.modelRequests += 1;
    return true;
  }

  snapshot(): { toolCalls: number; submissions: number; modelRequests: number } {
    return { toolCalls: this.toolCalls, submissions: this.submissions, modelRequests: this.modelRequests };
  }
}
