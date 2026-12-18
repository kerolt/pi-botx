import { describe, expect, it } from "vitest";
import { formatContextUsage } from "../../src/core/gateway/context-window.ts";

describe("上下文占用的展示文案", () => {
  it("会话未加载时说明未加载", () => {
    expect(formatContextUsage(undefined)).toBe("未加载");
  });

  it("缺少 token 统计时只给出窗口大小", () => {
    expect(formatContextUsage({ tokens: null, contextWindow: 200000, percent: null })).toBe(
      "待统计 / 200,000 tokens",
    );
  });

  it("有占用统计时给出占用、窗口与百分比", () => {
    expect(formatContextUsage({ tokens: 12345, contextWindow: 200000, percent: 6.2 })).toBe(
      "12,345 / 200,000 tokens（6%）",
    );
  });

  it("百分比按四舍五入取整", () => {
    expect(formatContextUsage({ tokens: 199500, contextWindow: 200000, percent: 99.75 })).toBe(
      "199,500 / 200,000 tokens（100%）",
    );
  });
});
