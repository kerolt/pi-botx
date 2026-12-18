import { describe, expect, it } from "vitest";
import { parseDeliveryReceipt } from "../../src/core/contracts/delivery.ts";
import { target } from "../fixtures.ts";

const baseReceipt = {
  id: "rcpt_01",
  target,
  createdAt: "2026-12-03T08:31:00Z",
};

describe("DeliveryReceipt", () => {
  it("接受成功的回执", () => {
    const receipt = { ...baseReceipt, status: "delivered", platformMessageId: "om_5678" };
    expect(parseDeliveryReceipt(receipt).status).toBe("delivered");
  });

  it("要求成功回执携带平台消息 ID", () => {
    expect(() => parseDeliveryReceipt({ ...baseReceipt, status: "delivered" })).toThrow(
      "DeliveryReceipt 校验失败",
    );
  });

  it("接受明确失败的回执", () => {
    const receipt = {
      ...baseReceipt,
      status: "failed",
      error: { code: "invalid_param", message: "chat_id 不存在" },
    };

    expect(parseDeliveryReceipt(receipt).status).toBe("failed");
  });

  it("要求失败回执携带错误说明", () => {
    expect(() => parseDeliveryReceipt({ ...baseReceipt, status: "failed" })).toThrow(
      "DeliveryReceipt 校验失败",
    );
  });

  it("接受结果未知的回执", () => {
    expect(parseDeliveryReceipt({ ...baseReceipt, status: "unknown" }).status).toBe("unknown");
  });

  it("拒绝未定义的状态", () => {
    expect(() => parseDeliveryReceipt({ ...baseReceipt, status: "pending" })).toThrow(
      "DeliveryReceipt 校验失败",
    );
  });
});
