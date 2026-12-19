import { describe, expect, it } from "vitest";
import {
  chatKeyOfTargetKey,
  deliveryChatKey,
  deliveryTargetKey,
  parseDeliveryTarget,
} from "../../src/core/contracts/target.ts";
import { target } from "../fixtures.ts";

describe("DeliveryTarget", () => {
  it("接受完整的投递目标", () => {
    expect(parseDeliveryTarget(target)).toEqual(target);
  });

  it("允许省略 threadId", () => {
    const withoutThread = { ...target, threadId: undefined };
    expect(parseDeliveryTarget(withoutThread).threadId).toBeUndefined();
  });

  it("拒绝缺少 chatId 的目标", () => {
    const { chatId: _chatId, ...incomplete } = target;
    expect(() => parseDeliveryTarget(incomplete)).toThrow("DeliveryTarget 校验失败");
  });

  it("拒绝额外字段", () => {
    expect(() => parseDeliveryTarget({ ...target, extra: true })).toThrow(
      "DeliveryTarget 校验失败",
    );
  });

  it("拒绝包含控制字符或路由分隔符的租户字段", () => {
    expect(() => parseDeliveryTarget({ ...target, tenantOrDomain: "tenant\u0001x" })).toThrow(
      "DeliveryTarget 校验失败",
    );
    expect(() => parseDeliveryTarget({ ...target, tenantOrDomain: "tenant\n100" })).toThrow(
      "DeliveryTarget 校验失败",
    );
  });

  it("拒绝包含空白字符的租户字段", () => {
    expect(() => parseDeliveryTarget({ ...target, tenantOrDomain: "tenant 100" })).toThrow(
      "DeliveryTarget 校验失败",
    );
  });

  it("接受域名形式的租户字段", () => {
    const tenantOrDomain = "example.feishu.cn";
    expect(parseDeliveryTarget({ ...target, tenantOrDomain }).tenantOrDomain).toBe(tenantOrDomain);
  });
});

describe("deliveryTargetKey", () => {
  it("包含路由键的全部字段", () => {
    const key = deliveryTargetKey(target);
    expect(key.split("\u0001")).toEqual([
      "support-bot",
      "feishu",
      "tenant-100",
      "oc_5f2a91",
      "omt_9c1d",
    ]);
  });

  it("区分有话题与无话题的聊天", () => {
    const { threadId: _threadId, ...direct } = target;
    expect(deliveryTargetKey(direct)).not.toBe(deliveryTargetKey(target));
  });

  it("同一目标生成稳定的键", () => {
    expect(deliveryTargetKey({ ...target })).toBe(deliveryTargetKey(target));
  });
});

describe("聊天级键", () => {
  it("忽略话题标识并保持五段", () => {
    const key = deliveryChatKey(target);

    expect(key.split("\u0001")).toEqual(["support-bot", "feishu", "tenant-100", "oc_5f2a91", ""]);
    expect(chatKeyOfTargetKey(deliveryTargetKey(target))).toBe(key);
    const { threadId: _threadId, ...chatTarget } = target;
    expect(deliveryChatKey(chatTarget)).toBe(key);
  });

  it("非五段的键直接抛出错误", () => {
    expect(() => chatKeyOfTargetKey("a\u0001b\u0001c\u0001d")).toThrow(Error);
    expect(() => chatKeyOfTargetKey("a\u0001b\u0001c\u0001d\u0001e\u0001f")).toThrow(Error);
  });
});
