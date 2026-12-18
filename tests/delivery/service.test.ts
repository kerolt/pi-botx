import { describe, expect, it } from "vitest";
import type { DeliveryReceipt } from "../../src/core/contracts/delivery.ts";
import { composeFinalText, mapReceiptForStorage } from "../../src/core/delivery/service.ts";

const target = {
  botId: "support-bot",
  channel: "feishu",
  tenantOrDomain: "tenant_test",
  chatId: "oc_test",
};

const createdAt = "2026-12-03T08:30:00.000Z";

describe("mapReceiptForStorage", () => {
  it("成功回执保留平台消息 ID", () => {
    const receipt: DeliveryReceipt = {
      id: "rcpt_1",
      target,
      status: "delivered",
      platformMessageId: "om_delivered",
      createdAt,
    };

    expect(mapReceiptForStorage(receipt)).toEqual({
      status: "delivered",
      platformMessageId: "om_delivered",
    });
  });

  it("未知回执同时保留平台消息 ID 与错误", () => {
    const receipt: DeliveryReceipt = {
      id: "rcpt_2",
      target,
      status: "unknown",
      platformMessageId: "om_partial",
      error: { code: "rate_limited", message: "请求过于频繁" },
      createdAt,
    };

    expect(mapReceiptForStorage(receipt)).toEqual({
      status: "unknown",
      platformMessageId: "om_partial",
      error: "rate_limited 请求过于频繁",
    });
  });

  it("未知回执没有平台消息 ID 时只保留错误", () => {
    const receipt: DeliveryReceipt = {
      id: "rcpt_3",
      target,
      status: "unknown",
      error: { message: "连接中断" },
      createdAt,
    };

    expect(mapReceiptForStorage(receipt)).toEqual({
      status: "unknown",
      error: "连接中断",
    });
  });

  it("失败回执只保留错误", () => {
    const receipt: DeliveryReceipt = {
      id: "rcpt_4",
      target,
      status: "failed",
      error: { code: "permission_denied", message: "没有权限" },
      createdAt,
    };

    expect(mapReceiptForStorage(receipt)).toEqual({
      status: "failed",
      error: "permission_denied 没有权限",
    });
  });
});

describe("composeFinalText", () => {
  it("成功时返回原始文本", () => {
    expect(composeFinalText("完成", "succeeded")).toBe("完成");
  });

  it("失败时追加明确通知", () => {
    expect(composeFinalText("部分输出", "failed", "上游调用失败：模型请求超时")).toBe(
      "部分输出\n\n上游调用失败：模型请求超时",
    );
  });

  it("没有错误说明时使用默认文案", () => {
    expect(composeFinalText("", "failed")).toBe("执行失败：未知错误");
  });

  it("保留流中已发送的空白，确保终态可以追加完整通知", () => {
    expect(composeFinalText(" ", "failed", "上游调用失败：超时")).toBe(" \n\n上游调用失败：超时");
  });

  it("取消时追加取消通知", () => {
    expect(composeFinalText("", "cancelled")).toBe("已取消执行。");
  });
});
