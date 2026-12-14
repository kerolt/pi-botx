import type { ChannelConnectionState } from "../contracts/channel.js";

/** 巡检需要读到的渠道状态。 */
export interface WatchdogChannel {
  readonly botId: string;
  readonly state: ChannelConnectionState;
}

/** 查询各 Bot 的渠道连接状态，并按 Bot 重建连接。 */
export interface ChannelConnectionControl {
  statuses(): readonly WatchdogChannel[];
  reconnectable(botId: string): boolean;
  reconnect(botId: string): Promise<unknown>;
}

export interface ConnectionWatchdogOptions {
  target: ChannelConnectionControl;
  /** 巡检间隔，默认 30000 毫秒。 */
  intervalMs?: number;
  /** 重连失败的原因，默认写入标准错误。 */
  onError?: (error: unknown) => void;
  /** 恢复连接后的通知。 */
  onRecovered?: (botId: string) => void;
}

const DEFAULT_INTERVAL_MS = 30_000;

/**
 * 定时检查各 Bot 的连接状态，非 connected 就重连。
 *
 * 覆盖三种无人接手的场景：切网后重建失败、SDK 自带重连次数用尽、
 * 半开连接被 `pingTimeout` 终止。判定只看连接结果，不推断故障原因。
 */
export class ConnectionWatchdog {
  readonly #options: ConnectionWatchdogOptions;
  readonly #target: ChannelConnectionControl;
  readonly #intervalMs: number;
  /** 正在进行重连的 Bot，避免同一轮或跨轮重复进入。 */
  readonly #running = new Set<string>();
  /** 进行中的巡检，停止时需要等它们结束。 */
  readonly #tasks = new Set<Promise<void>>();
  #timer: NodeJS.Timeout | undefined;
  #stopped = true;

  constructor(options: ConnectionWatchdogOptions) {
    this.#options = options;
    this.#target = options.target;
    this.#intervalMs = options.intervalMs ?? DEFAULT_INTERVAL_MS;
  }

  start(): void {
    if (!this.#stopped) {
      return;
    }

    this.#stopped = false;
    // 立即巡检一次，启动后不必等满一个间隔。
    this.#schedule(0);
  }

  async stop(): Promise<void> {
    this.#stopped = true;

    if (this.#timer !== undefined) {
      clearTimeout(this.#timer);
      this.#timer = undefined;
    }

    // 等待进行中的重连结束，避免关闭过程中再打开连接。
    while (this.#tasks.size > 0) {
      await Promise.all([...this.#tasks]);
    }
  }

  /** 执行一次巡检；定时器与测试共用。 */
  async poll(): Promise<void> {
    for (const channel of this.#target.statuses()) {
      await this.#repair(channel);
    }
  }

  async #repair(channel: WatchdogChannel): Promise<void> {
    if (channel.state === "connected") {
      return;
    }

    if (this.#running.has(channel.botId)) {
      return;
    }

    if (!this.#target.reconnectable(channel.botId)) {
      return;
    }

    this.#running.add(channel.botId);

    try {
      await this.#target.reconnect(channel.botId);
      this.#options.onRecovered?.(channel.botId);
    } catch (error) {
      this.#report(error);
    } finally {
      this.#running.delete(channel.botId);
    }
  }

  #schedule(delayMs: number = this.#intervalMs): void {
    this.#timer = setTimeout(() => {
      this.#tick();
    }, delayMs);

    // 定时器不阻止进程退出，退出由信号处理决定。
    this.#timer.unref();
  }

  #tick(): void {
    this.#timer = undefined;

    const task = this.#pollSafely().finally(() => {
      this.#tasks.delete(task);
    });

    this.#tasks.add(task);

    if (!this.#stopped) {
      this.#schedule();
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

    console.error(`[network] 连接巡检失败：${messageOf(error)}`);
  }
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
