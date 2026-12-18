import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { FeishuChannelAdapter } from "../../src/channel/feishu/adapter.ts";
import { createFeishuChannelFactory } from "../../src/channel/feishu/factory.ts";
import { ChannelManager } from "../../src/core/channel/manager.ts";
import type { ChannelAdapterFactory } from "../../src/core/contracts/index.ts";
import type { Bot } from "../../src/core/domain/bot.ts";
import { botFor } from "../gateway/harness.ts";

const appId = process.env.PI_IM_FEISHU_APP_ID;
const appSecret = process.env.PI_IM_FEISHU_APP_SECRET;
const hasCredentials = appId !== undefined && appSecret !== undefined;

let root: string;
let bot: Bot;
let other: Bot;
let factory: ChannelAdapterFactory;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "pi-im-bot-connect-"));
  bot = botFor(join(root, "workspace"), "support-bot", "feishu-support");
  other = botFor(join(root, "workspace"), "review-bot", "feishu-review");
  factory = createFeishuChannelFactory({ mediaDir: join(root, "media") });
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

function createManager(
  bots: Bot[],
  registry: ReadonlyMap<string, ChannelAdapterFactory>,
  credentials: Record<string, Record<string, string>> = {
    "feishu-support": { appId: appId ?? "test-app", appSecret: appSecret ?? "test-secret" },
    "feishu-review": { appId: appId ?? "test-app", appSecret: appSecret ?? "test-secret" },
  },
): ChannelManager {
  return new ChannelManager({
    bots,
    credentials,
    registry,
    onInboundMessage: async () => {},
    onInteractionAnswer: async () => ({ kind: "rejected", reason: "测试环境不处理卡片回答" }),
  });
}

describe("ChannelManager 错误路径", () => {
  it("Bot 不存在返回 404", async () => {
    const manager = createManager([bot], new Map([["feishu", factory]]));

    await expect(manager.connect("missing-bot")).rejects.toMatchObject({ kind: "not_found" });
    expect(manager.size).toBe(0);
  });

  it("Bot 停用返回 409", async () => {
    const manager = createManager([{ ...bot, enabled: false }], new Map([["feishu", factory]]));

    await expect(manager.connect("support-bot")).rejects.toMatchObject({ kind: "conflict" });
    await expect(manager.disconnect("support-bot")).rejects.toMatchObject({ kind: "conflict" });
    expect(manager.size).toBe(0);
  });

  it("未注册渠道工厂返回 409", async () => {
    const manager = createManager([bot], new Map());

    await expect(manager.connect("support-bot")).rejects.toMatchObject({ kind: "conflict" });
    await expect(manager.probe("support-bot")).rejects.toMatchObject({ kind: "conflict" });
    expect(manager.size).toBe(0);
  });

  it("缺少凭据返回 409", async () => {
    const manager = createManager([bot], new Map([["feishu", factory]]), {});

    await expect(manager.connect("support-bot")).rejects.toMatchObject({ kind: "conflict" });
    await expect(manager.probe("support-bot")).rejects.toMatchObject({ kind: "conflict" });
    expect(manager.size).toBe(0);
  });

  it("未连接时 disconnect 幂等返回未连接状态", async () => {
    const manager = createManager([bot], new Map([["feishu", factory]]));

    const first = await manager.disconnect("support-bot");
    const second = await manager.disconnect("support-bot");

    expect(first).toMatchObject({ botId: "support-bot", state: "disconnected" });
    expect(second).toMatchObject({ botId: "support-bot", state: "disconnected" });
    expect(manager.size).toBe(0);
    expect(manager.statuses()).toEqual([]);
  });

  it("飞书适配器实现 probe 且不要求已连接", () => {
    const adapter = new FeishuChannelAdapter(
      bot,
      { appId: "test-app", appSecret: "test-secret" },
      { mediaDir: join(root, "media") },
    );

    expect(typeof adapter.probe).toBe("function");
    expect(adapter.status().state).toBe("disconnected");
  });
});

describe.skipIf(!hasCredentials)("ChannelManager 真实连接", () => {
  function realManager(bots: Bot[]): ChannelManager {
    return createManager(bots, new Map([["feishu", factory]]), {
      "feishu-support": { appId: appId ?? "", appSecret: appSecret ?? "" },
      "feishu-review": { appId: appId ?? "", appSecret: appSecret ?? "" },
    });
  }

  it("connect 幂等、状态刷新与 disconnect", async () => {
    const manager = realManager([bot, other]);

    try {
      const first = await manager.connect("support-bot");
      expect(first.state).toBe("connected");
      const adapter = manager.adapterFor("support-bot");
      expect(adapter).toBeDefined();

      const second = await manager.connect("support-bot");
      expect(second.state).toBe("connected");
      expect(manager.adapterFor("support-bot")).toBe(adapter);
      expect(manager.size).toBe(1);
      expect(manager.statuses()).toEqual([
        expect.objectContaining({ botId: "support-bot", state: "connected" }),
      ]);

      await manager.connect("review-bot");
      expect(manager.size).toBe(2);

      const disconnected = await manager.disconnect("support-bot");
      expect(disconnected.state).toBe("disconnected");
      expect(manager.adapterFor("support-bot")).toBeUndefined();
      expect(manager.adapterFor("review-bot")).toBeDefined();
      expect(manager.size).toBe(1);

      await expect(manager.disconnect("support-bot")).resolves.toMatchObject({
        state: "disconnected",
      });
    } finally {
      await manager.stop();
    }
  }, 60_000);

  it("probe 用真实凭据返回机器人标识", async () => {
    const manager = realManager([bot]);

    const result = await manager.probe("support-bot");

    expect(result.ok).toBe(true);
    expect(result.detail).toContain("机器人");
  }, 60_000);
});
