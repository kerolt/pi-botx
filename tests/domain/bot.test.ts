import { describe, expect, it } from "vitest";
import { defaultAccessPolicy, parseBot } from "../../src/core/domain/bot.ts";
import { bot } from "../fixtures.ts";

describe("Bot", () => {
  it("接受完整的机器人配置", () => {
    expect(parseBot(bot)).toEqual(bot);
  });

  it("允许省略时间戳", () => {
    expect(parseBot({ ...bot, createdAt: undefined }).createdAt).toBeUndefined();
  });

  it("省略模型时继承 Pi 默认模型", () => {
    const { model: _model, ...withoutModel } = bot;
    expect(parseBot(withoutModel).model).toBeUndefined();
  });

  it("拒绝相对路径的工作区", () => {
    expect(() => parseBot({ ...bot, workspace: "projects/pi-im" })).toThrow("Bot 校验失败");
  });

  it("拒绝未知的忙碌策略", () => {
    expect(() => parseBot({ ...bot, busyStrategy: "drop" })).toThrow("Bot 校验失败");
  });

  it("拒绝非法的凭据引用名", () => {
    expect(() => parseBot({ ...bot, credentialRef: "Feishu Support" })).toThrow("Bot 校验失败");
  });

  it("拒绝内联的凭据值", () => {
    expect(() =>
      parseBot({ ...bot, credentials: { appId: "cli_a1b2c3", appSecret: "secret" } }),
    ).toThrow("Bot 校验失败");
  });

  it("拒绝缺少访问策略的配置", () => {
    const { access: _access, ...withoutAccess } = bot;
    expect(() => parseBot(withoutAccess)).toThrow("Bot 校验失败");
  });

  it("允许省略卡片开关，省略时使用卡片", () => {
    expect(parseBot(bot).cards).toBeUndefined();
  });

  it("接受关闭卡片的配置", () => {
    expect(parseBot({ ...bot, cards: false }).cards).toBe(false);
  });

  it("拒绝非布尔的卡片开关", () => {
    expect(() => parseBot({ ...bot, cards: "auto" })).toThrow("Bot 校验失败");
  });

  it("拒绝未知的模型字段", () => {
    expect(() =>
      parseBot({ ...bot, model: { provider: "anthropic", id: "claude", temperature: 0.2 } }),
    ).toThrow("Bot 校验失败");
  });
});

describe("defaultAccessPolicy", () => {
  it("默认拒绝全部发送者和命令", () => {
    const policy = defaultAccessPolicy();

    expect(policy.directUsers).toEqual([]);
    expect(policy.groups).toEqual([]);
    expect(policy.commands.allow).toEqual([]);
  });

  it("默认要求群聊 @机器人 且忽略其它机器人", () => {
    const policy = defaultAccessPolicy();

    expect(policy.groupTrigger.requireMention).toBe(true);
    expect(policy.groupTrigger.respondToBots).toBe(false);
  });
});
