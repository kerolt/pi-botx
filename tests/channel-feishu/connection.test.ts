import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { FeishuChannelAdapter } from "../../src/channel/feishu/adapter.ts";
import type { Bot } from "../../src/core/domain/bot.ts";
import { botFor } from "../gateway/harness.ts";

const appId = process.env.PI_IM_FEISHU_APP_ID;
const appSecret = process.env.PI_IM_FEISHU_APP_SECRET;
const hasCredentials = appId !== undefined && appSecret !== undefined;

let root: string;
let bot: Bot;

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "pi-im-feishu-live-"));
  bot = botFor(join(root, "workspace"), "support-bot", "feishu-support");
});

afterAll(async () => {
  await rm(root, { recursive: true, force: true });
});

describe("真实飞书连接", () => {
  it.skipIf(!hasCredentials)("使用可用凭据建立连接", async () => {
    const adapter = new FeishuChannelAdapter(
      bot,
      { appId: appId ?? "", appSecret: appSecret ?? "" },
      { mediaDir: join(root, "media") },
    );

    await adapter.start({
      bot,
      credentials: { appId: appId ?? "", appSecret: appSecret ?? "" },
      onInboundMessage: async () => {},
      onInteractionAnswer: async () => ({ kind: "rejected", reason: "测试环境不处理卡片回答" }),
    });

    expect(adapter.status().state).toBe("connected");

    await adapter.stop();
  });
});
