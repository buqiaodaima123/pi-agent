import { describe, expect, it } from "vitest";
import { nextAttemptDelaySeconds, withJitter } from "../../src/notifications/outbox.js";

describe("通知重试节奏", () => {
  const schedule = [1, 5, 15, 60, 180];

  it("按 1/5/15/60/180 递增，之后封顶", () => {
    expect([1, 2, 3, 4, 5, 6].map((attempts) => nextAttemptDelaySeconds(attempts, schedule))).toEqual([1, 5, 15, 60, 180, 180]);
  });

  it("空 schedule 返回 0", () => {
    expect(nextAttemptDelaySeconds(3, [])).toBe(0);
  });

  it("jitter 不产生负数", () => {
    for (const random of [0, 0.5, 1]) {
      expect(withJitter(1, 0.2, () => random)).toBeGreaterThanOrEqual(0);
    }
  });

  it("jitter 在 ±20% 内", () => {
    expect(withJitter(100, 0.2, () => 0)).toBeCloseTo(80, 5);
    expect(withJitter(100, 0.2, () => 1)).toBeCloseTo(120, 5);
    expect(withJitter(100, 0.2, () => 0.5)).toBeCloseTo(100, 5);
  });
});
