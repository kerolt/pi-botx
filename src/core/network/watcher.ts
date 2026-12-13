import { type NetworkProbe, systemNetworkProbe } from "./probe.js";
import { type NetworkSnapshot, snapshotKey } from "./snapshot.js";

export interface NetworkChange {
  previous: NetworkSnapshot;
  current: NetworkSnapshot;
}

export interface NetworkWatcherOptions {
  /** 网络变化后的动作，通常是重建渠道长连接。 */
  onChange: (change: NetworkChange) => Promise<void> | void;
  /** 轮询或重建失败的原因，默认写入标准错误。 */
  onError?: (error: unknown) => void;
  /** 探测实现，测试可替换。 */
  probe?: NetworkProbe;
  /** 轻量探测的间隔，默认 15000 毫秒。 */
  intervalMs?: number;
  /** 兜底读取完整快照的间隔，默认 600000 毫秒。 */
  routeIntervalMs?: number;
}

const DEFAULT_INTERVAL_MS = 15000;
const DEFAULT_ROUTE_INTERVAL_MS = 600000;

/**
 * 定时比较网络状态。轻量摘要变化或到达兜底周期时读完整快照，
 * 快照变化时执行一次 `onChange`；重建期间的新变化在结束后补一次。
 */
export class NetworkWatcher {
  readonly #options: NetworkWatcherOptions;
  readonly #probe: NetworkProbe;
  readonly #intervalMs: number;
  readonly #routeIntervalMs: number;
  #summary: string | undefined;
  #baseline: NetworkSnapshot | undefined;
  #lastSnapshotAt: number | undefined;
  #timer: NodeJS.Timeout | undefined;
  /** 进行中的轮询与重建，停止时需要等它们结束。 */
  readonly #tasks = new Set<Promise<void>>();
  #busy = false;
  #dirty = false;
  #stopped = true;

  constructor(options: NetworkWatcherOptions) {
    this.#options = options;
    this.#probe = options.probe ?? systemNetworkProbe;
    this.#intervalMs = options.intervalMs ?? DEFAULT_INTERVAL_MS;
    this.#routeIntervalMs = options.routeIntervalMs ?? DEFAULT_ROUTE_INTERVAL_MS;
  }

  start(): void {
    if (!this.#stopped) {
      return;
    }

    this.#stopped = false;
    // 立即读一次，建立比较基准。
    this.#schedule(0);
  }

  async stop(): Promise<void> {
    this.#stopped = true;

    if (this.#timer !== undefined) {
      clearTimeout(this.#timer);
      this.#timer = undefined;
    }

    // 等待进行中的轮询与重建结束，避免关闭过程中再打开连接。
    while (this.#tasks.size > 0) {
      await Promise.all([...this.#tasks]);
    }
  }

  /** 执行一次轮询；定时器与测试共用。 */
  async poll(): Promise<void> {
    await this.#pollOnce(false);
  }

  async #pollOnce(force: boolean): Promise<void> {
    const summary = await this.#probe.summary();
    const now = Date.now();
    const summaryChanged = this.#summary !== undefined && summary !== this.#summary;
    const snapshotDue =
      this.#lastSnapshotAt === undefined || now - this.#lastSnapshotAt >= this.#routeIntervalMs;

    this.#summary = summary;

    if (!force && !summaryChanged && !snapshotDue) {
      return;
    }

    const current = await this.#probe.snapshot();
    this.#lastSnapshotAt = now;

    if (this.#baseline === undefined) {
      this.#baseline = current;
      return;
    }

    if (snapshotKey(this.#baseline) === snapshotKey(current)) {
      return;
    }

    if (this.#busy) {
      this.#dirty = true;
      return;
    }

    const previous = this.#baseline;
    this.#baseline = current;
    this.#busy = true;

    try {
      await this.#options.onChange({ previous, current });
    } finally {
      this.#busy = false;
    }

    if (this.#dirty) {
      this.#dirty = false;
      await this.#pollOnce(true);
    }
  }

  #schedule(delayMs: number = this.#intervalMs): void {
    this.#timer = setTimeout(() => {
      this.#tick();
    }, delayMs);

    // 定时器不阻止进程退出，退出由信号处理决定。
    this.#timer.unref();
  }

  /** 轮询节奏独立于重建，重建期间仍然可以发现新的变化。 */
  #tick(): void {
    this.#timer = undefined;

    const task = this.#pollSafely().finally(() => {
      this.#tasks.delete(task);
    });

    this.#tasks.add(task);

    if (!this.#stopped) {
      this.#schedule(this.#intervalMs);
    }
  }

  async #pollSafely(): Promise<void> {
    try {
      await this.poll();
    } catch (error) {
      this.#report(error);
    }
  }

  #report(error: unknown): void {
    if (this.#options.onError !== undefined) {
      this.#options.onError(error);
      return;
    }

    console.error(`[network] 网络监听失败：${messageOf(error)}`);
  }
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
