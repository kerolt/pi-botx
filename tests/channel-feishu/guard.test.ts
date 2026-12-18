import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { buildOutboundSendSteps, FeishuChannelAdapter } from "../../src/channel/feishu/adapter.ts";
import type { DeliveryTarget, OutboundMessage } from "../../src/core/contracts/index.ts";
import { ContractError } from "../../src/core/contracts/validation.ts";
import type { Bot } from "../../src/core/domain/bot.ts";
import { botFor } from "../gateway/harness.ts";

const target: DeliveryTarget = {
  botId: "support-bot",
  channel: "feishu",
  tenantOrDomain: "tenant_test",
  chatId: "oc_test",
};

let root: string;
let bot: Bot;
let adapter: FeishuChannelAdapter;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "pi-im-feishu-guard-"));
  bot = botFor(join(root, "workspace"), "support-bot", "feishu-support");
  // 构造适配器不会建立连接，也不会发送网络请求。
  adapter = new FeishuChannelAdapter(
    bot,
    { appId: "test-app", appSecret: "test-secret" },
    { mediaDir: join(root, "media") },
  );
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

describe("飞书出站目标校验", () => {
  it("send 拒绝其他 Bot 的投递目标", async () => {
    const message: OutboundMessage = {
      target: { ...target, botId: "other-bot" },
      blocks: [{ kind: "text", text: "越界消息" }],
    };

    await expect(adapter.send(message)).rejects.toBeInstanceOf(ContractError);
    await expect(adapter.send(message)).rejects.toThrow("投递目标与当前 Bot 不一致");
  });

  it("send 拒绝其他渠道的投递目标", async () => {
    const message: OutboundMessage = {
      target: { ...target, channel: "slack" },
      blocks: [{ kind: "text", text: "越界消息" }],
    };

    await expect(adapter.send(message)).rejects.toBeInstanceOf(ContractError);
    await expect(adapter.send(message)).rejects.toThrow("投递目标与当前渠道不一致");
  });

  it("stream 拒绝其他 Bot 的投递目标", async () => {
    let producerCalled = false;

    await expect(
      adapter.stream({ ...target, botId: "other-bot" }, async () => {
        producerCalled = true;
      }),
    ).rejects.toBeInstanceOf(ContractError);

    expect(producerCalled).toBe(false);
  });

  it("交互块转换为卡片输入", () => {
    const message: OutboundMessage = {
      target,
      blocks: [
        {
          kind: "interaction",
          requestId: "req_1",
          prompt: "确认",
          input: { kind: "confirm" },
        },
      ],
    };

    const [step] = buildOutboundSendSteps(message);
    expect(step?.input).toMatchObject({ card: { config: { update_multi: true } } });
  });

  it("平台文件键返回 failed 回执", async () => {
    const message: OutboundMessage = {
      target,
      blocks: [{ kind: "image", source: { kind: "platform", key: "img_key" } }],
    };

    const receipt = await adapter.send(message);

    expect(receipt.status).toBe("failed");
  });

  it("纯转换函数仍然可用", () => {
    expect(buildOutboundSendSteps({ target, blocks: [{ kind: "text", text: "你好" }] })).toEqual([
      { input: { text: "你好" } },
    ]);
  });
});
