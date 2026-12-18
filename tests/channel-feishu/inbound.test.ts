import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { normalize } from "@larksuiteoapi/node-sdk";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { FeishuChannelAdapter } from "../../src/channel/feishu/adapter.ts";
import type { Bot } from "../../src/core/domain/bot.ts";
import { botFor } from "../gateway/harness.ts";
import { type RawEventOptions, rawEvent } from "./raw-event.ts";

let root: string;
let bot: Bot;
let adapter: FeishuChannelAdapter;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "pi-im-feishu-in-"));
  bot = botFor(join(root, "workspace"), "support-bot", "feishu-support");
  adapter = new FeishuChannelAdapter(
    bot,
    { appId: "test-app", appSecret: "test-secret" },
    { mediaDir: join(root, "media") },
  );
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

async function convert(options: RawEventOptions) {
  const normalized = await normalize(rawEvent(options), {
    botIdentity: { openId: "ou_bot", name: "pi-im" },
    includeRaw: true,
  });

  return adapter.convertInbound(normalized);
}

describe("飞书入站转换", () => {
  it("转换私聊文本", async () => {
    const message = await convert({ content: { text: "你好" } });

    expect(message.eventId).toBe("evt_test");
    expect(message.target).toMatchObject({
      botId: "support-bot",
      channel: "feishu",
      tenantOrDomain: "tenant_test",
      chatId: "oc_test",
    });
    expect(message.conversation.type).toBe("direct");
    expect(message.sender).toEqual({ id: "ou_user", isBot: false });
    expect(message.trigger).toEqual({ kind: "direct" });
    expect(message.blocks).toEqual([{ kind: "text", text: "你好" }]);
  });

  it("转换群聊 @机器人 文本", async () => {
    const message = await convert({
      chatType: "group",
      mentions: [{ key: "@_user_1", id: { open_id: "ou_bot" }, name: "pi-im" }],
      content: { text: "@_user_1 帮我看下构建" },
    });

    expect(message.conversation.type).toBe("group");
    expect(message.trigger).toEqual({ kind: "mention" });
    expect(message.blocks).toEqual([{ kind: "text", text: "帮我看下构建" }]);
    expect(message.mentions).toEqual([{ id: "ou_bot", name: "pi-im", isBot: true }]);
  });

  it("转换话题群消息", async () => {
    const message = await convert({
      chatType: "group",
      threadId: "omt_thread",
      mentions: [{ key: "@_user_1", id: { open_id: "ou_bot" }, name: "pi-im" }],
      content: { text: "@_user_1 继续讨论" },
    });

    expect(message.conversation.type).toBe("topic");
    expect(message.target.threadId).toBe("omt_thread");
  });

  it("私聊回复直接标记 reply", async () => {
    const message = await convert({ parentId: "om_parent" });

    expect(message.replyToMessageId).toBe("om_parent");
    expect(message.trigger).toEqual({ kind: "reply" });
  });

  it("入站消息 ID 与被引用消息 ID 保持独立", async () => {
    const message = await convert({ messageId: "om_self", parentId: "om_parent" });

    expect(message.messageId).toBe("om_self");
    expect(message.replyToMessageId).toBe("om_parent");
  });

  it("群聊回复其他成员时仍识别 @机器人", async () => {
    const message = await convert({
      chatType: "group",
      messageId: "om_self",
      parentId: "om_other_member",
      mentions: [{ key: "@_user_1", id: { open_id: "ou_bot" }, name: "pi-im" }],
      content: { text: "@_user_1 看下这条" },
    });

    expect(message.messageId).toBe("om_self");
    expect(message.replyToMessageId).toBe("om_other_member");
    expect(message.trigger).toEqual({ kind: "mention" });
  });

  it("群聊回复且未 @机器人时按普通消息处理", async () => {
    const message = await convert({
      chatType: "group",
      parentId: "om_other_member",
      content: { text: "这条消息内容" },
    });

    expect(message.trigger).toEqual({ kind: "direct" });
  });

  it("识别私聊命令", async () => {
    const message = await convert({ content: { text: "/status 当前状态" } });

    expect(message.trigger).toEqual({ kind: "command", command: "/status" });
    expect(message.blocks).toEqual([{ kind: "text", text: "/status 当前状态" }]);
  });

  it("群聊 @机器人 的命令带有 mention 来源", async () => {
    const message = await convert({
      chatType: "group",
      mentions: [{ key: "@_user_1", id: { open_id: "ou_bot" }, name: "pi-im" }],
      content: { text: "@_user_1 /status" },
    });

    expect(message.trigger).toEqual({ kind: "command", command: "/status", via: "mention" });
  });

  it("群聊未 @机器人的命令没有来源", async () => {
    const message = await convert({
      chatType: "group",
      content: { text: "/status" },
    });

    expect(message.trigger).toEqual({ kind: "command", command: "/status" });
  });

  it("识别机器人发送者", async () => {
    const message = await convert({ senderIsBot: true });

    expect(message.sender.isBot).toBe(true);
  });
});
