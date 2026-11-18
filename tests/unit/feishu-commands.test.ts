import { describe, expect, it } from "vitest";
import { normalizeText, parseCommand } from "../../src/feishu/commands.js";

describe("飞书命令解析", () => {
  it("去掉 @ 提及并解析默认 10 分钟", () => {
    expect(parseCommand("@_user_1 排查 product-catalog")).toEqual({ kind: "diagnose", service: "product-catalog", windowMinutes: 10 });
  });

  it("支持指定分钟并做上下限截断", () => {
    expect(parseCommand("@_user_1 排查 checkout 最近30分钟")).toEqual({ kind: "diagnose", service: "checkout", windowMinutes: 30 });
    expect(parseCommand("排查 checkout 最近999分钟")).toEqual({ kind: "diagnose", service: "checkout", windowMinutes: 60 });
  });

  it("解析查询与取消（UUID）", () => {
    const id = "3f2504e0-4f89-11d3-9a0c-0305e82c3301";
    expect(parseCommand("查询 " + id)).toEqual({ kind: "query", incidentId: id });
    expect(parseCommand("取消 " + id)).toEqual({ kind: "cancel", runId: id });
  });

  it("支持 8 位短编号与追问", () => {
    expect(parseCommand("查询 b00c3a2a")).toEqual({ kind: "query", incidentId: "b00c3a2a" });
    expect(parseCommand("取消 03b9d0e1")).toEqual({ kind: "cancel", runId: "03b9d0e1" });
    expect(parseCommand("追问 b00c3a2a 为什么不是支付服务的问题？")).toEqual({
      kind: "followup",
      incidentId: "b00c3a2a",
      question: "为什么不是支付服务的问题？",
    });
  });

  it("帮助与未知命令", () => {
    expect(parseCommand("帮助").kind).toBe("help");
    expect(parseCommand("你好").kind).toBe("unknown");
    expect(parseCommand("排查").kind).toBe("unknown");
  });

  it("normalize 压缩空白", () => {
    expect(normalizeText("@_user_2   排查   cart   ")).toBe("排查 cart");
  });
});
