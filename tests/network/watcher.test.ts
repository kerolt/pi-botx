import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { NetworkChange } from "../../src/core/network/index.js";
import type { NetworkProbe } from "../../src/core/network/probe.js";
import type { NetworkSnapshot } from "../../src/core/network/snapshot.js";
import { NetworkWatcher } from "../../src/core/network/watcher.js";

const ETH: NetworkSnapshot = {
  interface: "enp172s0",
  gateway: "10.65.0.1",
  addresses: ["10.65.222.104"],
};

const WIFI: NetworkSnapshot = {
  interface: "wlp173s0",
  gateway: "10.206.211.201",
  addresses: ["10.206.211.202"],
};

interface FakeProbe extends NetworkProbe {
  counts: { summary: number; snapshot: number };
}

/** 按顺序返回摘要与快照，用尽后重复最后一个。 */
function fakeProbe(summaries: string[], snapshots: NetworkSnapshot[]): FakeProbe {
  const counts = { summary: 0, snapshot: 0 };

  return {
    counts,
    summary: async () => {
      const value = summaries[Math.min(counts.summary, summaries.length - 1)];
      counts.summary += 1;

      if (value === undefined) {
        throw new Error("测试需要至少一个摘要");
      }

      return value;
    },
    snapshot: async () => {
      const value = snapshots[Math.min(counts.snapshot, snapshots.length - 1)];
      counts.snapshot += 1;

      if (value === undefined) {
        throw new Error("测试需要至少一个快照");
      }

      return value;
    },
  };
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("NetworkWatcher", () => {
  it("首次轮询只建立基准，不触发重建", async () => {
    const changes: NetworkChange[] = [];
    const probe = fakeProbe(["wifi up"], [WIFI]);
    const watcher = new NetworkWatcher({
      intervalMs: 1000,
      probe,
      onChange: (change) => {
        changes.push(change);
      },
    });

    watcher.start();
    await vi.advanceTimersByTimeAsync(0);

    expect(changes).toEqual([]);
    expect(probe.counts).toEqual({ summary: 1, snapshot: 1 });

    await watcher.stop();
  });

  it("默认轮询间隔为 15 秒", async () => {
    const probe = fakeProbe(["wifi up"], [WIFI]);
    const watcher = new NetworkWatcher({ probe, onChange: () => {} });

    watcher.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(probe.counts.summary).toBe(1);

    await vi.advanceTimersByTimeAsync(14000);
    expect(probe.counts.summary).toBe(1);

    await vi.advanceTimersByTimeAsync(1000);
    expect(probe.counts.summary).toBe(2);

    await watcher.stop();
  });

  it("摘要不变且未到兜底周期时不读快照", async () => {
    const probe = fakeProbe(["wifi up"], [WIFI]);
    const watcher = new NetworkWatcher({
      intervalMs: 1000,
      routeIntervalMs: 60000,
      probe,
      onChange: () => {},
    });

    watcher.start();
    await vi.advanceTimersByTimeAsync(10000);

    expect(probe.counts.summary).toBe(11);
    expect(probe.counts.snapshot).toBe(1);

    await watcher.stop();
  });

  it("摘要变化时立即读快照并触发一次重建", async () => {
    const changes: NetworkChange[] = [];
    const probe = fakeProbe(["wifi up", "wifi up", "wifi down"], [WIFI, ETH]);
    const watcher = new NetworkWatcher({
      intervalMs: 1000,
      routeIntervalMs: 60000,
      probe,
      onChange: (change) => {
        changes.push(change);
      },
    });

    watcher.start();
    await vi.advanceTimersByTimeAsync(2000);

    expect(changes).toEqual([{ previous: WIFI, current: ETH }]);
    expect(probe.counts.snapshot).toBe(2);

    await watcher.stop();
  });

  it("摘要变化但默认路由没变时不触发重建", async () => {
    const changes: NetworkChange[] = [];
    const probe = fakeProbe(["wifi up", "loopback up"], [WIFI, WIFI]);
    const watcher = new NetworkWatcher({
      intervalMs: 1000,
      routeIntervalMs: 60000,
      probe,
      onChange: (change) => {
        changes.push(change);
      },
    });

    watcher.start();
    await vi.advanceTimersByTimeAsync(2000);

    expect(changes).toEqual([]);
    expect(probe.counts.snapshot).toBe(2);

    await watcher.stop();
  });

  it("到达兜底周期时即使摘要不变也读快照", async () => {
    const changes: NetworkChange[] = [];
    const probe = fakeProbe(["wifi up"], [WIFI, ETH]);
    const watcher = new NetworkWatcher({
      intervalMs: 1000,
      routeIntervalMs: 5000,
      probe,
      onChange: (change) => {
        changes.push(change);
      },
    });

    watcher.start();
    await vi.advanceTimersByTimeAsync(5000);

    expect(changes).toEqual([{ previous: WIFI, current: ETH }]);
    expect(probe.counts.snapshot).toBe(2);

    await watcher.stop();
  });

  it("重建期间的新变化在结束后补一次", async () => {
    const changes: NetworkChange[] = [];
    let release: (() => void) | undefined;
    const hold = new Promise<void>((resolve) => {
      release = resolve;
    });

    const probe = fakeProbe(["a", "b", "c"], [ETH, WIFI, ETH]);
    const watcher = new NetworkWatcher({
      intervalMs: 1000,
      routeIntervalMs: 60000,
      probe,
      onChange: async (change) => {
        changes.push(change);

        if (changes.length === 1) {
          await hold;
        }
      },
    });

    watcher.start();
    await vi.advanceTimersByTimeAsync(2000);

    expect(changes).toEqual([{ previous: ETH, current: WIFI }]);

    release?.();
    await vi.advanceTimersByTimeAsync(0);

    expect(changes).toEqual([
      { previous: ETH, current: WIFI },
      { previous: WIFI, current: ETH },
    ]);

    await watcher.stop();
  });

  it("读取失败交给 onError，不中断轮询", async () => {
    const errors: unknown[] = [];
    let calls = 0;

    const watcher = new NetworkWatcher({
      intervalMs: 1000,
      probe: {
        summary: async () => {
          calls += 1;

          if (calls === 1) {
            throw new Error("读取接口失败");
          }

          return "wifi up";
        },
        snapshot: async () => WIFI,
      },
      onChange: () => {},
      onError: (error) => {
        errors.push(error);
      },
    });

    watcher.start();
    await vi.advanceTimersByTimeAsync(2000);

    expect(errors).toHaveLength(1);
    expect(calls).toBeGreaterThanOrEqual(2);

    await watcher.stop();
  });

  it("停止后不再轮询", async () => {
    const probe = fakeProbe(["wifi up"], [WIFI]);
    const watcher = new NetworkWatcher({
      intervalMs: 1000,
      probe,
      onChange: () => {},
    });

    watcher.start();
    await vi.advanceTimersByTimeAsync(0);
    await watcher.stop();

    const settled = probe.counts.summary;
    await vi.advanceTimersByTimeAsync(5000);

    expect(probe.counts.summary).toBe(settled);
  });

  it("poll 可以直接驱动一次比较", async () => {
    const changes: NetworkChange[] = [];
    const probe = fakeProbe(["a", "b"], [ETH, WIFI]);
    const watcher = new NetworkWatcher({
      intervalMs: 1000,
      routeIntervalMs: 60000,
      probe,
      onChange: (change) => {
        changes.push(change);
      },
    });

    await watcher.poll();
    await watcher.poll();

    expect(changes).toEqual([{ previous: ETH, current: WIFI }]);
  });
});
