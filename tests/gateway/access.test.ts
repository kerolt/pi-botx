import { describe, expect, it } from "vitest";
import { evaluateAccess } from "../../src/core/gateway/access.ts";
import { inbound } from "./fixtures.ts";
import { ADMIN_ID, botFor, USER_ID } from "./harness.ts";

const bot = botFor("/tmp/pi-im-workspace", "support-bot", "feishu-support");

describe("evaluateAccess", () => {
  it("允许私聊白名单用户", () => {
    expect(evaluateAccess(bot, inbound({ senderId: USER_ID }))).toEqual({ allowed: true });
  });

  it("拒绝不在私聊白名单的用户", () => {
    expect(evaluateAccess(bot, inbound({ senderId: "ou_stranger" }))).toEqual({
      allowed: false,
      reason: "sender_not_allowed",
      detail: "私聊用户不在白名单：ou_stranger",
    });
  });

  it("管理员跳过私聊白名单", () => {
    expect(evaluateAccess(bot, inbound({ senderId: ADMIN_ID }))).toEqual({ allowed: true });
  });

  it("允许白名单群聊中 @机器人 的消息", () => {
    const message = inbound({ chatType: "group", senderId: "ou_stranger" });

    expect(evaluateAccess(bot, message)).toEqual({ allowed: true });
  });

  it("允许白名单群聊中直接回复机器人的消息", () => {
    const message = inbound({
      chatType: "group",
      senderId: "ou_stranger",
      trigger: { kind: "reply" },
    });

    expect(evaluateAccess(bot, message)).toEqual({ allowed: true });
  });

  it("拒绝不在白名单的群聊", () => {
    const message = inbound({ chatType: "group", chatId: "oc_other" });

    expect(evaluateAccess(bot, message)).toEqual({
      allowed: false,
      reason: "group_not_allowed",
      detail: "群聊不在白名单：oc_other",
    });
  });

  it("群聊要求 @机器人 或直接回复", () => {
    const message = inbound({ chatType: "group", trigger: { kind: "direct" } });

    expect(evaluateAccess(bot, message)).toEqual({
      allowed: false,
      reason: "mention_required",
      detail: "群聊消息需要 @机器人 或直接回复",
    });
  });

  it("允许命令白名单中的命令", () => {
    const message = inbound({ trigger: { kind: "command", command: "/status" } });

    expect(evaluateAccess(bot, message)).toEqual({ allowed: true });
  });

  it("命令权限由网关分发时判断", () => {
    const message = inbound({ trigger: { kind: "command", command: "/deploy" } });

    // 访问检查只管发送者、群聊与触发规则；命令白名单在分发时校验，
    // 以便对未授权命令给出可见回复。
    expect(evaluateAccess(bot, message)).toEqual({ allowed: true });
  });

  it("群聊命令必须 @机器人 或直接回复", () => {
    const message = inbound({
      chatType: "group",
      trigger: { kind: "command", command: "/status" },
    });

    expect(evaluateAccess(bot, message)).toEqual({
      allowed: false,
      reason: "mention_required",
      detail: "群聊消息需要 @机器人 或直接回复",
    });
  });

  it("管理员跳过命令权限", () => {
    const message = inbound({
      senderId: ADMIN_ID,
      trigger: { kind: "command", command: "/deploy" },
    });

    expect(evaluateAccess(bot, message)).toEqual({ allowed: true });
  });

  it("默认拒绝机器人发送的消息", () => {
    const message = inbound({ senderId: "bot_other", isBot: true });

    expect(evaluateAccess(bot, message)).toEqual({
      allowed: false,
      reason: "bot_message_not_allowed",
      detail: "未允许响应 Bot 消息：bot_other",
    });
  });

  it("允许响应机器人消息时仍检查私聊白名单", () => {
    const allowBots = {
      ...bot,
      access: {
        ...bot.access,
        groupTrigger: { requireMention: true, respondToBots: true },
      },
    };

    expect(evaluateAccess(allowBots, inbound({ senderId: "bot_other", isBot: true }))).toEqual({
      allowed: false,
      reason: "sender_not_allowed",
      detail: "私聊用户不在白名单：bot_other",
    });
  });

  it("白名单中的机器人发送者允许", () => {
    const allowBots = {
      ...bot,
      access: {
        ...bot.access,
        directUsers: [...bot.access.directUsers, "bot_other"],
        groupTrigger: { requireMention: true, respondToBots: true },
      },
    };

    expect(evaluateAccess(allowBots, inbound({ senderId: "bot_other", isBot: true }))).toEqual({
      allowed: true,
    });
  });
});
