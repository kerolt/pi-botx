import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createFeishuChannelFactory } from "../../src/channel/feishu/factory.js";
import { ChannelError } from "../../src/core/channel/errors.js";
import { ChannelManager } from "../../src/core/channel/manager.js";
import type {
  ChannelAdapter,
  ChannelAdapterFactory,
  ChannelCapabilities,
  ChannelCommandPanelReport,
  ChannelCommandSpec,
} from "../../src/core/contracts/index.js";
import type { Bot } from "../../src/core/domain/bot.js";
import { botFor } from "../gateway/harness.js";

let root: string;
let bot: Bot;
let factory: ChannelAdapterFactory;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "pi-im-channel-"));
  bot = botFor(join(root, "workspace"), "support-bot", "feishu-support");
  factory = createFeishuChannelFactory({ mediaDir: join(root, "media") });
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

function createManager(
  bots: Bot[],
  registry: ReadonlyMap<string, ChannelAdapterFactory>,
  credentials: Record<string, Record<string, string>> = {},
): ChannelManager {
  return new ChannelManager({
    bots,
    credentials,
    registry,
    onInboundMessage: async () => {},
    onInteractionAnswer: async () => ({ kind: "rejected", reason: "测试环境不处理卡片回答" }),
  });
}

describe("ChannelManager", () => {
  it("没有注册工厂时不创建适配器", async () => {
    const manager = createManager([bot], new Map(), {
      "feishu-support": { appId: "test-app", appSecret: "test-secret" },
    });

    await manager.start();

    expect(manager.size).toBe(0);
    expect(manager.statuses()).toEqual([]);
    expect(manager.adapterFor("support-bot")).toBeUndefined();

    await manager.stop();
  });

  it("跳过停用的 Bot", async () => {
    const disabled: Bot = { ...bot, enabled: false };
    const manager = createManager([disabled], new Map([["feishu", factory]]), {
      "feishu-support": { appId: "test-app", appSecret: "test-secret" },
    });

    await manager.start();

    expect(manager.size).toBe(0);
    await manager.stop();
  });

  it("缺少凭据时拒绝启动", async () => {
    const manager = createManager([bot], new Map([["feishu", factory]]));

    await expect(manager.start()).rejects.toBeInstanceOf(ChannelError);
    expect(manager.size).toBe(0);
  });

  it("停止空管理器保持安静", async () => {
    const manager = createManager([bot], new Map());

    await expect(manager.stop()).resolves.toBeUndefined();
  });
});

const PANEL_CAPABILITIES: ChannelCapabilities = {
  channel: "feishu",
  threads: false,
  streaming: false,
  markdown: true,
  cards: false,
  media: { image: false, file: false },
  interactions: [],
};

const COMMANDS: readonly ChannelCommandSpec[] = [{ name: "help", description: "查看命令列表" }];

const PANEL_REPORT: ChannelCommandPanelReport = {
  added: ["help"],
  updated: [],
  removed: [],
  failed: [],
};

interface FakeAdapterOptions {
  syncCommands?: (commands: readonly ChannelCommandSpec[]) => Promise<ChannelCommandPanelReport>;
  reconnect?: () => Promise<void>;
}

/** 不连接任何平台的适配器，只记录面板同步调用。 */
function fakeFactory(options: FakeAdapterOptions = {}): ChannelAdapterFactory {
  return {
    channel: "feishu",
    create: () => {
      const adapter: ChannelAdapter = {
        capabilities: PANEL_CAPABILITIES,
        start: async () => {},
        stop: async () => {},
        status: () => ({ state: "connected", updatedAt: new Date().toISOString() }),
        send: async () => {
          throw new Error("测试环境不发送消息");
        },
      };

      if (options.syncCommands !== undefined) {
        adapter.syncCommands = options.syncCommands;
      }

      if (options.reconnect !== undefined) {
        adapter.reconnect = options.reconnect;
      }

      return adapter;
    },
  };
}

function panelManager(
  factory: ChannelAdapterFactory,
  commands: readonly ChannelCommandSpec[] = COMMANDS,
): ChannelManager {
  return new ChannelManager({
    bots: [bot],
    credentials: { "feishu-support": { appId: "test-app", appSecret: "test-secret" } },
    registry: new Map([["feishu", factory]]),
    commands,
    onInboundMessage: async () => {},
    onInteractionAnswer: async () => ({ kind: "rejected", reason: "测试环境不处理卡片回答" }),
  });
}

describe("ChannelManager 命令面板同步", () => {
  it("start 激活后按注入的命令同步面板", async () => {
    const seen: (readonly ChannelCommandSpec[])[] = [];
    const manager = panelManager(
      fakeFactory({
        syncCommands: async (commands) => {
          seen.push(commands);
          return PANEL_REPORT;
        },
      }),
    );

    await manager.start();

    expect(seen).toEqual([COMMANDS]);
    expect(manager.statuses()[0]?.commands).toEqual(PANEL_REPORT);

    await manager.stop();
  });

  it("connect 也会触发面板同步", async () => {
    let calls = 0;
    const manager = panelManager(
      fakeFactory({
        syncCommands: async () => {
          calls += 1;
          return PANEL_REPORT;
        },
      }),
    );

    const status = await manager.connect("support-bot");

    expect(calls).toBe(1);
    expect(status.commands).toEqual(PANEL_REPORT);

    await manager.stop();
  });

  it("同步失败只记录原因，连接状态不变", async () => {
    const manager = panelManager(
      fakeFactory({
        syncCommands: async () => {
          throw new Error("应用缺少 application:app_slash_command:write 权限");
        },
      }),
    );

    await manager.start();

    const status = manager.statuses()[0];
    expect(status?.state).toBe("connected");
    expect(status?.commands).toBeUndefined();
    expect(status?.commandPanelError).toBe("应用缺少 application:app_slash_command:write 权限");

    await manager.stop();
  });

  it("渠道不实现面板能力时不调用", async () => {
    const manager = panelManager(fakeFactory());

    await manager.start();

    const status = manager.statuses()[0];
    expect(status?.commands).toBeUndefined();
    expect(status?.commandPanelError).toBeUndefined();

    await manager.stop();
  });

  it("命令清单为空时不调用", async () => {
    let calls = 0;
    const manager = panelManager(
      fakeFactory({
        syncCommands: async () => {
          calls += 1;
          return PANEL_REPORT;
        },
      }),
      [],
    );

    await manager.start();

    expect(calls).toBe(0);

    await manager.stop();
  });
});

describe("ChannelManager 网络重建", () => {
  function secondBot(): Bot {
    return { ...bot, id: "review-bot", credentialRef: "feishu-review" };
  }

  const credentials = {
    "feishu-support": { appId: "test-app", appSecret: "test-secret" },
    "feishu-review": { appId: "test-app", appSecret: "test-secret" },
  };

  /** 记录重建调用的假工厂，可按 Bot 注入失败。 */
  function reconnectFactory(
    calls: string[],
    failures: Record<string, Error> = {},
  ): ChannelAdapterFactory {
    return {
      channel: "feishu",
      create: (target) => ({
        capabilities: PANEL_CAPABILITIES,
        start: async () => {},
        stop: async () => {},
        status: () => ({ state: "connected", updatedAt: new Date().toISOString() }),
        send: async () => {
          throw new Error("测试环境不发送消息");
        },
        reconnect: async () => {
          calls.push(target.id);

          const failure = failures[target.id];

          if (failure !== undefined) {
            throw failure;
          }
        },
      }),
    };
  }

  it("重建全部已连接渠道", async () => {
    const calls: string[] = [];
    const manager = createManager(
      [bot, secondBot()],
      new Map([["feishu", reconnectFactory(calls)]]),
      credentials,
    );

    await manager.start();
    await manager.reconnectAll();

    expect(calls).toEqual(["support-bot", "review-bot"]);

    await manager.stop();
  });

  it("单个失败不阻断其余渠道，失败原因汇总抛出", async () => {
    const calls: string[] = [];
    const manager = createManager(
      [bot, secondBot()],
      new Map([["feishu", reconnectFactory(calls, { "support-bot": new Error("握手超时") })]]),
      credentials,
    );

    await manager.start();

    const error = await manager.reconnectAll().catch((thrown: unknown) => thrown);

    expect(error).toBeInstanceOf(AggregateError);
    expect((error as AggregateError).errors.map((entry) => (entry as Error).message)).toEqual([
      "Bot support-bot 重建连接失败：握手超时",
    ]);
    expect(calls).toEqual(["support-bot", "review-bot"]);

    await manager.stop();
  });

  it("未实现重建的适配器直接跳过", async () => {
    const manager = panelManager(fakeFactory());

    await manager.start();

    await expect(manager.reconnectAll()).resolves.toBeUndefined();

    await manager.stop();
  });
});
