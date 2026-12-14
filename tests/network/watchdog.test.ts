import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ChannelManager } from "../../src/core/channel/manager.js";
import type {
  ChannelAdapter,
  ChannelAdapterFactory,
  ChannelCapabilities,
  ChannelConnectionState,
} from "../../src/core/contracts/channel.js";
import { ConnectionWatchdog, type WatchdogChannel } from "../../src/core/network/watchdog.js";
import { botFor } from "../gateway/harness.js";

interface FakeTarget {
  channels: WatchdogChannel[];
  reconnects: string[];
  unsupported: Set<string>;
  failures: Map<string, Error>;
  target: {
    statuses: () => readonly WatchdogChannel[];
    reconnectable: (botId: string) => boolean;
    reconnect: (botId: string) => Promise<unknown>;
  };
}

/** 按 Bot 记录重连调用，可按 Bot 注入失败。 */
function fakeTarget(
  channels: WatchdogChannel[],
  options: { unsupported?: string[]; failures?: Record<string, Error> } = {},
): FakeTarget {
  const reconnects: string[] = [];
  const unsupported = new Set(options.unsupported ?? []);
  const failures = new Map(Object.entries(options.failures ?? {}));

  return {
    channels,
    reconnects,
    unsupported,
    failures,
    target: {
      statuses: () => channels,
      reconnectable: (botId) => !unsupported.has(botId),
      reconnect: async (botId) => {
        reconnects.push(botId);

        const failure = failures.get(botId);

        if (failure !== undefined) {
          throw failure;
        }

        return { botId, channel: "feishu", state: "connected", updatedAt: "" };
      },
    },
  };
}

function channel(botId: string, state: ChannelConnectionState): WatchdogChannel {
  return { botId, state };
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("ConnectionWatchdog", () => {
  it("已连接的 Bot 不触发重连", async () => {
    const fake = fakeTarget([channel("support-bot", "connected")]);
    const watchdog = new ConnectionWatchdog({ target: fake.target });

    await watchdog.poll();

    expect(fake.reconnects).toEqual([]);
  });

  it("失败与连接中的 Bot 都触发重连", async () => {
    const fake = fakeTarget([
      channel("support-bot", "failed"),
      channel("review-bot", "connecting"),
      channel("other-bot", "connected"),
    ]);
    const watchdog = new ConnectionWatchdog({ target: fake.target });

    await watchdog.poll();

    expect(fake.reconnects).toEqual(["support-bot", "review-bot"]);
  });

  it("渠道不支持重建时跳过", async () => {
    const fake = fakeTarget([channel("support-bot", "failed")], { unsupported: ["support-bot"] });
    const watchdog = new ConnectionWatchdog({ target: fake.target });

    await watchdog.poll();

    expect(fake.reconnects).toEqual([]);
  });

  it("重连失败时记录原因并继续处理其余 Bot", async () => {
    const fake = fakeTarget([channel("support-bot", "failed"), channel("review-bot", "failed")], {
      failures: { "support-bot": new Error("握手超时") },
    });
    const errors: unknown[] = [];
    const watchdog = new ConnectionWatchdog({
      target: fake.target,
      onError: (error) => {
        errors.push(error);
      },
    });

    await watchdog.poll();

    expect(fake.reconnects).toEqual(["support-bot", "review-bot"]);
    expect(errors).toHaveLength(1);
    expect((errors[0] as Error).message).toBe("握手超时");
  });

  it("恢复后回调收到 Bot 标识", async () => {
    const fake = fakeTarget([channel("support-bot", "failed")]);
    const recovered: string[] = [];
    const watchdog = new ConnectionWatchdog({
      target: fake.target,
      onRecovered: (botId) => {
        recovered.push(botId);
      },
    });

    await watchdog.poll();

    expect(recovered).toEqual(["support-bot"]);
  });

  it("同一个 Bot 的上一轮未结束时不会重复进入", async () => {
    const fake = fakeTarget([channel("support-bot", "failed")]);
    let release: (() => void) | undefined;
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    let enters = 0;

    const target = {
      statuses: () => fake.channels,
      reconnectable: () => true,
      reconnect: async (botId: string) => {
        enters += 1;
        await blocked;
        return { botId };
      },
    };

    const watchdog = new ConnectionWatchdog({ target });
    const first = watchdog.poll();
    const second = watchdog.poll();

    release?.();
    await Promise.all([first, second]);

    expect(enters).toBe(1);
  });

  it("启动后按间隔重复巡检", async () => {
    const fake = fakeTarget([channel("support-bot", "failed")]);
    const watchdog = new ConnectionWatchdog({ target: fake.target, intervalMs: 1_000 });

    watchdog.start();
    await vi.advanceTimersByTimeAsync(0);

    expect(fake.reconnects).toEqual(["support-bot"]);

    await vi.advanceTimersByTimeAsync(1_000);

    expect(fake.reconnects).toEqual(["support-bot", "support-bot"]);

    await watchdog.stop();
  });

  it("停止后等待进行中的重连结束", async () => {
    const fake = fakeTarget([channel("support-bot", "failed")]);
    let finished = false;

    const target = {
      statuses: () => fake.channels,
      reconnectable: () => true,
      reconnect: async (botId: string) => {
        await new Promise((resolve) => setTimeout(resolve, 100));
        finished = true;
        return { botId };
      },
    };

    const watchdog = new ConnectionWatchdog({ target, intervalMs: 1_000 });
    watchdog.start();
    await vi.advanceTimersByTimeAsync(0);

    const stopping = watchdog.stop();
    await vi.advanceTimersByTimeAsync(100);
    await stopping;

    expect(finished).toBe(true);
  });
});

const CAPABILITIES: ChannelCapabilities = {
  channel: "feishu",
  threads: false,
  streaming: false,
  markdown: true,
  cards: false,
  media: { image: false, file: false },
  interactions: [],
};

/** 可按需把状态置为失败，并记录前 failedAttempts 次重建失败。 */
function flakyFactory(failedAttempts: number): {
  factory: ChannelAdapterFactory;
  attempts: () => number;
  fail: () => void;
} {
  let attempts = 0;
  let state: ChannelConnectionState = "connected";

  const factory: ChannelAdapterFactory = {
    channel: "feishu",
    create: (): ChannelAdapter => ({
      capabilities: CAPABILITIES,
      start: async () => {
        state = "connected";
      },
      stop: async () => {
        state = "disconnected";
      },
      status: () => ({ state, updatedAt: new Date().toISOString() }),
      send: async () => {
        throw new Error("测试环境不发送消息");
      },
      reconnect: async () => {
        attempts += 1;

        if (attempts <= failedAttempts) {
          state = "failed";
          throw new Error("握手超时");
        }

        state = "connected";
      },
    }),
  };

  return {
    factory,
    attempts: () => attempts,
    fail: () => {
      state = "failed";
    },
  };
}

describe("ConnectionWatchdog 与 ChannelManager", () => {
  it("重建失败后下一轮巡检验上并恢复", async () => {
    const { factory, attempts, fail } = flakyFactory(1);
    const bot = botFor("/tmp/pi-im-watchdog", "support-bot", "feishu-support");
    const manager = new ChannelManager({
      bots: [bot],
      credentials: { "feishu-support": { appId: "test-app", appSecret: "test-secret" } },
      registry: new Map([["feishu", factory]]),
      onInboundMessage: async () => {},
      onInteractionAnswer: async () => ({ kind: "rejected", reason: "测试环境不处理卡片回答" }),
    });
    const recovered: string[] = [];
    const errors: unknown[] = [];

    await manager.start();
    fail();

    const watchdog = new ConnectionWatchdog({
      target: manager,
      onRecovered: (botId) => {
        recovered.push(botId);
      },
      onError: (error) => {
        errors.push(error);
      },
    });

    await watchdog.poll();

    expect(manager.statuses()[0]?.state).toBe("failed");
    expect(errors).toHaveLength(1);
    expect(recovered).toEqual([]);

    await watchdog.poll();

    expect(manager.statuses()[0]?.state).toBe("connected");
    expect(recovered).toEqual(["support-bot"]);
    expect(attempts()).toBe(2);

    await manager.stop();
  });
});
