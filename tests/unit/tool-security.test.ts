import { describe, expect, it } from "vitest";
import { readCode, searchCode, defaultRepository } from "../../src/adapters/code.js";
import { assertInScope, assertWindow } from "../../src/tools/contracts.js";

const repo = defaultRepository(process.cwd());
const sha = "dedc0178918e260823323b8d95005a8cb924b007";

describe("代码工具边界", () => {
  it("拒绝绝对路径", () => {
    expect(() => readCode(repo, sha, "/etc/passwd")).toThrow(/OUT_OF_SCOPE/);
  });

  it("拒绝路径穿越", () => {
    expect(() => readCode(repo, sha, "src/../../etc/passwd")).toThrow(/OUT_OF_SCOPE/);
  });

  it("拒绝未授权目录", () => {
    expect(() => readCode(repo, sha, "internal/tools/foo.go")).toThrow(/OUT_OF_SCOPE/);
  });

  it("拒绝非 40 位 SHA", () => {
    expect(() => readCode(repo, "main", "src/product-catalog/main.go")).toThrow(/INVALID_ARGUMENT/);
  });

  it("拒绝超长检索词", () => {
    expect(() => searchCode(repo, sha, "x".repeat(201))).toThrow(/INVALID_ARGUMENT/);
  });
});

describe("run 作用域与时间窗", () => {
  const window = { start: "2026-11-17T08:00:00.000Z", end: "2026-11-17T08:10:00.000Z" };

  it("拒绝不在允许集合的服务", () => {
    expect(() => assertInScope("payment", ["product-catalog"])).toThrow(/OUT_OF_SCOPE/);
  });

  it("允许窗口内查询", () => {
    expect(() => assertWindow("2026-11-17T08:02:00.000Z", "2026-11-17T08:05:00.000Z", window)).not.toThrow();
  });

  it("拒绝超出冻结窗口的查询", () => {
    expect(() => assertWindow("2026-11-17T09:00:00.000Z", "2026-11-17T09:05:00.000Z", window)).toThrow(/OUT_OF_SCOPE/);
  });

  it("拒绝区间倒置", () => {
    expect(() => assertWindow(window.end, window.start, window)).toThrow(/INVALID_ARGUMENT/);
  });
});
