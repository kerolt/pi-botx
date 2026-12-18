import { describe, expect, it } from "vitest";
import { buildOutboundSendSteps } from "../../src/channel/feishu/adapter.ts";
import type { DeliveryTarget, OutboundMessage } from "../../src/core/contracts/index.ts";
import { outboundAnchorOf } from "../../src/core/delivery/service.ts";
import { inbound } from "../gateway/fixtures.ts";

const target: DeliveryTarget = {
  botId: "support-bot",
  channel: "feishu",
  tenantOrDomain: "tenant_test",
  chatId: "oc_test",
  threadId: "omt_thread",
};

describe("话题出站引用", () => {
  it("话题内每一块都使用同一锚点并在话题内回复", () => {
    const message: OutboundMessage = {
      target,
      blocks: [
        { kind: "text", text: "第一段" },
        { kind: "text", text: "第二段" },
        { kind: "file", source: { kind: "localPath", path: "/tmp/a.log" }, name: "a.log" },
      ],
      replyToMessageId: "om_inbound",
      replyInThread: true,
    };

    const steps = buildOutboundSendSteps(message);

    expect(steps).toHaveLength(3);
    for (const step of steps) {
      expect(step.replyTo).toBe("om_inbound");
      expect(step.replyInThread).toBe(true);
    }
  });

  it("非话题消息只有第一块引用", () => {
    const { threadId: _threadId, ...targetWithoutThread } = target;
    const message: OutboundMessage = {
      target: targetWithoutThread,
      blocks: [
        { kind: "text", text: "第一段" },
        { kind: "text", text: "第二段" },
      ],
      replyToMessageId: "om_inbound",
    };

    const steps = buildOutboundSendSteps(message);

    expect(steps[0]).toMatchObject({ replyTo: "om_inbound" });
    expect(steps[0]?.replyInThread).toBeUndefined();
    expect(steps[1]).toEqual({ input: { text: "第二段" } });
  });

  it("没有锚点时话题标记不生效", () => {
    const steps = buildOutboundSendSteps({
      target,
      blocks: [
        { kind: "text", text: "第一段" },
        { kind: "text", text: "第二段" },
      ],
      replyInThread: true,
    });

    expect(steps[0]?.replyTo).toBeUndefined();
    expect(steps[1]?.replyTo).toBeUndefined();
  });
});

describe("outboundAnchorOf", () => {
  it("话题使用入站消息 ID 作为锚点", () => {
    const message = {
      ...inbound({ chatType: "group", threadId: "omt_thread" }),
      messageId: "om_inbound",
      replyToMessageId: "om_other",
    };

    expect(outboundAnchorOf(message)).toEqual({
      replyToMessageId: "om_inbound",
      replyInThread: true,
    });
  });

  it("非话题引用入站消息 ID 但不进入话题", () => {
    const message = { ...inbound(), messageId: "om_inbound" };

    expect(outboundAnchorOf(message)).toEqual({ replyToMessageId: "om_inbound" });
  });

  it("没有消息 ID 时退回被引用消息 ID", () => {
    const message = { ...inbound(), replyToMessageId: "om_parent" };

    expect(outboundAnchorOf(message)).toEqual({ replyToMessageId: "om_parent" });
  });

  it("两者都没有时返回空选项", () => {
    expect(outboundAnchorOf(inbound())).toEqual({});
  });
});
