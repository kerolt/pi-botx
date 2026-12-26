import { randomUUID } from "node:crypto";
import type { ResolvedCredentials } from "../config/credentials.ts";
import { type PiImConfig, resolveLifecycleConfig } from "../config/schema.ts";
import type { ChannelAdapterFactory } from "../contracts/channel.ts";
import type { DeliveryReceipt } from "../contracts/delivery.ts";
import type { LifecycleNotice } from "../contracts/notice.ts";
import { type DeliveryTarget, deliveryTargetKey } from "../contracts/target.ts";
import type { Bot } from "../domain/bot.ts";
import type { StateStore } from "../state/store.ts";
import type {
  LifecycleEventDecision,
  LifecycleEventKind,
  LifecycleEventRecord,
  LifecycleNoticeDeliveryInput,
} from "../state/types.ts";
import {
  buildExitNotice,
  buildStartNotice,
  classifyExitEvent,
  consumeGracefulStopMarker,
  type ExitContext,
  GRACEFUL_STOP_REASON,
} from "./event.ts";
import { resolveLifecycleTargets } from "./targets.ts";

/** 单目标发送超时上限（毫秒）。 */
export const DEFAULT_SEND_TIMEOUT_MS = 5_000;
/** 单轮通知总超时上限（毫秒）。 */
export const DEFAULT_TOTAL_TIMEOUT_MS = 15_000;

export interface LifecycleNoticeServiceOptions {
  config: PiImConfig;
  credentials: ResolvedCredentials;
  state: StateStore;
  registry: ReadonlyMap<string, ChannelAdapterFactory>;
  dataDir: string;
  now?: () => Date;
  sendTimeoutMs?: number;
  totalTimeoutMs?: number;
  onWarning?: (message: string) => void;
}

export interface StartContext {
  invocationId?: string;
}

export interface LifecycleNoticeReport {
  event: LifecycleEventRecord;
  deliveries: LifecycleNoticeDeliveryInput[];
}

/**
 * 核心生命周期提示服务。不依赖 ChannelManager、Gateway 或具体渠道实现，
 * 负责退出类型判定、目标解析、开关校验、防刷屏冷却、分组发送与事件落库。
 */
export class LifecycleNoticeService {
  readonly #config: PiImConfig;
  readonly #credentials: ResolvedCredentials;
  readonly #state: StateStore;
  readonly #registry: ReadonlyMap<string, ChannelAdapterFactory>;
  readonly #dataDir: string;
  readonly #now: () => Date;
  readonly #sendTimeoutMs: number;
  readonly #totalTimeoutMs: number;
  readonly #onWarning: (message: string) => void;

  constructor(options: LifecycleNoticeServiceOptions) {
    this.#config = options.config;
    this.#credentials = options.credentials;
    this.#state = options.state;
    this.#registry = options.registry;
    this.#dataDir = options.dataDir;
    this.#now = options.now ?? (() => new Date());
    this.#sendTimeoutMs = options.sendTimeoutMs ?? DEFAULT_SEND_TIMEOUT_MS;
    this.#totalTimeoutMs = options.totalTimeoutMs ?? DEFAULT_TOTAL_TIMEOUT_MS;
    this.#onWarning = options.onWarning ?? ((message) => console.warn(`[lifecycle] ${message}`));
  }

  /** 处理退出提示（由 `pimo notify-exit` 调用）。 */
  async notifyExit(context: ExitContext = {}): Promise<LifecycleNoticeReport> {
    const occurredAt = this.#now().toISOString();
    const marker = await consumeGracefulStopMarker(this.#dataDir);
    const classification = classifyExitEvent(context, marker);
    const lifecycle = resolveLifecycleConfig(this.#config.runtime);

    if (
      context.invocationId !== undefined &&
      this.#state.lifecycleEvents.hasInvocationEvent(context.invocationId, "exit")
    ) {
      return this.#suppressedWithoutRecording({
        kind: "exit",
        reason: classification.reason,
        occurredAt,
        context,
        detail: classification.detail,
        decision: "suppressed_duplicate",
      });
    }

    if (!lifecycle.notifyOnExit) {
      return this.#recordOnly({
        kind: "exit",
        reason: classification.reason,
        occurredAt,
        context,
        detail: classification.detail,
        decision: "disabled",
      });
    }

    // 离线态去重：上一次记录已是 exit 且期间从未恢复上线，抑制崩溃循环刷屏。
    const latest = this.#state.lifecycleEvents.latest();
    if (latest?.kind === "exit") {
      return this.#recordOnly({
        kind: "exit",
        reason: classification.reason,
        occurredAt,
        context,
        detail: classification.detail,
        decision: "suppressed_duplicate",
      });
    }

    // 异常高频震荡冷却：正常停止不受冷却窗口阻塞。
    if (classification.abnormal && lifecycle.cooldownSeconds > 0) {
      const lastAbnormalExit = this.#state.lifecycleEvents.latestSent({
        kind: "exit",
        excludeReasons: [GRACEFUL_STOP_REASON],
      });

      if (this.#withinCooldown(lastAbnormalExit, occurredAt, lifecycle.cooldownSeconds)) {
        return this.#recordOnly({
          kind: "exit",
          reason: classification.reason,
          occurredAt,
          context,
          detail: classification.detail,
          decision: "suppressed_cooldown",
        });
      }
    }

    const notice = buildExitNotice(classification, occurredAt);

    return this.#dispatch({
      kind: "exit",
      reason: classification.reason,
      occurredAt,
      context,
      detail: classification.detail,
      notice,
    });
  }

  /** 处理启动恢复提示（由主进程在就绪后调用）。 */
  async notifyStart(context: StartContext = {}): Promise<LifecycleNoticeReport> {
    const occurredAt = this.#now().toISOString();
    const lastExit = this.#state.lifecycleEvents.latestByKind("exit");
    const { reason, notice } = buildStartNotice(lastExit, occurredAt);
    const lifecycle = resolveLifecycleConfig(this.#config.runtime);
    const exitContext: ExitContext =
      context.invocationId === undefined ? {} : { invocationId: context.invocationId };

    if (
      context.invocationId !== undefined &&
      this.#state.lifecycleEvents.hasInvocationEvent(context.invocationId, "start")
    ) {
      return this.#suppressedWithoutRecording({
        kind: "start",
        reason,
        occurredAt,
        context: exitContext,
        decision: "suppressed_duplicate",
      });
    }

    if (!lifecycle.notifyOnStart) {
      return this.#recordOnly({
        kind: "start",
        reason,
        occurredAt,
        context: exitContext,
        decision: "disabled",
      });
    }

    // 异常高频震荡冷却：对应异常退出被冷却抑制，或距上次异常恢复发送不足冷却窗口时抑制。
    if (reason === "abnormal_recovery" && lifecycle.cooldownSeconds > 0) {
      const suppressedLastExit = lastExit?.decision === "suppressed_cooldown";
      const lastAbnormalStart = this.#state.lifecycleEvents.latestSent({
        kind: "start",
        excludeReasons: ["initial_start", "normal_restart"],
      });

      if (
        suppressedLastExit ||
        this.#withinCooldown(lastAbnormalStart, occurredAt, lifecycle.cooldownSeconds)
      ) {
        return this.#recordOnly({
          kind: "start",
          reason,
          occurredAt,
          context: exitContext,
          decision: "suppressed_cooldown",
        });
      }
    }

    return this.#dispatch({
      kind: "start",
      reason,
      occurredAt,
      context: exitContext,
      notice,
    });
  }

  async #dispatch(input: {
    kind: LifecycleEventKind;
    reason: string;
    occurredAt: string;
    context: ExitContext;
    detail?: string;
    notice: LifecycleNotice;
  }): Promise<LifecycleNoticeReport> {
    const targets = resolveLifecycleTargets({
      bots: this.#config.bots,
      credentials: this.#credentials,
      state: this.#state,
    });

    if (targets.length === 0) {
      return this.#recordOnly({
        kind: input.kind,
        reason: input.reason,
        occurredAt: input.occurredAt,
        context: input.context,
        ...(input.detail === undefined ? {} : { detail: input.detail }),
        decision: "no_targets",
      });
    }

    const botsById = new Map(this.#config.bots.map((bot) => [bot.id, bot]));
    const grouped = groupTargetsByBot(targets);
    const deliveries: LifecycleNoticeDeliveryInput[] = [];
    const deadline = Date.now() + this.#totalTimeoutMs;

    for (const [botId, botTargets] of grouped) {
      const bot = botsById.get(botId);

      if (bot === undefined) {
        continue;
      }

      const botDeliveries = await this.#sendForBot(bot, botTargets, input.notice, deadline);
      deliveries.push(...botDeliveries);
    }

    const deliveredCount = deliveries.filter((item) => item.status === "delivered").length;
    const failedCount = deliveries.filter((item) => item.status === "failed").length;
    const unknownCount = deliveries.filter((item) => item.status === "unknown").length;
    const skippedCount = deliveries.filter((item) => item.status === "skipped").length;

    const decision: LifecycleEventDecision =
      skippedCount === deliveries.length
        ? "no_capable_channel"
        : deliveredCount > 0 || unknownCount > 0
          ? "sent"
          : "send_failed";

    const event = this.#state.lifecycleEvents.record(
      {
        id: randomUUID(),
        kind: input.kind,
        reason: input.reason,
        ...(input.context.serviceResult === undefined
          ? {}
          : { serviceResult: input.context.serviceResult }),
        ...(input.context.exitCode === undefined ? {} : { exitCode: input.context.exitCode }),
        ...(input.context.exitStatus === undefined ? {} : { exitStatus: input.context.exitStatus }),
        ...(input.context.invocationId === undefined
          ? {}
          : { invocationId: input.context.invocationId }),
        occurredAt: input.occurredAt,
        decision,
        targetCount: targets.length,
        deliveredCount,
        failedCount,
        unknownCount,
        ...(input.detail === undefined ? {} : { detail: input.detail }),
      },
      deliveries,
    );

    return { event, deliveries };
  }

  async #sendForBot(
    bot: Bot,
    targets: readonly DeliveryTarget[],
    notice: LifecycleNotice,
    deadline: number,
  ): Promise<LifecycleNoticeDeliveryInput[]> {
    const factory = this.#registry.get(bot.channel);

    if (factory?.createNoticeClient === undefined) {
      this.#onWarning(`渠道 ${bot.channel}（Bot ${bot.id}）未实现生命周期提示能力，已跳过`);

      return targets.map((target) => ({
        id: randomUUID(),
        botId: bot.id,
        channel: bot.channel,
        targetKey: deliveryTargetKey(target),
        status: "skipped",
        error: `渠道 ${bot.channel} 不支持生命周期提示`,
        createdAt: this.#now().toISOString(),
      }));
    }

    const credentials = this.#credentials[bot.credentialRef];
    if (credentials === undefined) {
      return targets.map((target) => ({
        id: randomUUID(),
        botId: bot.id,
        channel: bot.channel,
        targetKey: deliveryTargetKey(target),
        status: "failed",
        error: `缺少凭据：${bot.credentialRef}`,
        createdAt: this.#now().toISOString(),
      }));
    }

    const client = factory.createNoticeClient(bot, credentials);
    const deliveries: LifecycleNoticeDeliveryInput[] = [];

    try {
      for (const target of targets) {
        const remaining = deadline - Date.now();

        if (remaining <= 0) {
          deliveries.push({
            id: randomUUID(),
            botId: bot.id,
            channel: bot.channel,
            targetKey: deliveryTargetKey(target),
            status: "failed",
            error: `超出生命周期提示总时限（${this.#totalTimeoutMs}ms）`,
            createdAt: this.#now().toISOString(),
          });
          continue;
        }

        const timeoutMs = Math.min(this.#sendTimeoutMs, remaining);
        const delivery = await this.#sendOne(client, target, notice, timeoutMs);
        deliveries.push(delivery);
      }
    } finally {
      try {
        await client.close?.();
      } catch (error) {
        this.#onWarning(`关闭 ${bot.id} 提示客户端失败：${errorMessageOf(error)}`);
      }
    }

    return deliveries;
  }

  async #sendOne(
    client: { send(target: DeliveryTarget, notice: LifecycleNotice): Promise<DeliveryReceipt> },
    target: DeliveryTarget,
    notice: LifecycleNotice,
    timeoutMs: number,
  ): Promise<LifecycleNoticeDeliveryInput> {
    const targetKey = deliveryTargetKey(target);

    try {
      const outcome = await raceWithTimeout(() => client.send(target, notice), timeoutMs);

      if (outcome.timedOut) {
        this.#onWarning(`发送提示到 ${target.chatId} 超时（${timeoutMs}ms）`);

        return {
          id: randomUUID(),
          botId: target.botId,
          channel: target.channel,
          targetKey,
          status: "unknown",
          error: `发送超时（${timeoutMs}ms），投递结果未知`,
          createdAt: this.#now().toISOString(),
        };
      }

      const receipt = outcome.value;

      if (receipt.status === "delivered") {
        return {
          id: randomUUID(),
          botId: target.botId,
          channel: target.channel,
          targetKey,
          status: "delivered",
          platformMessageId: receipt.platformMessageId,
          createdAt: this.#now().toISOString(),
        };
      }

      const detail = receipt.error?.message ?? "发送失败";
      this.#onWarning(`发送提示到 ${target.chatId} ${receipt.status}：${detail}`);

      return {
        id: randomUUID(),
        botId: target.botId,
        channel: target.channel,
        targetKey,
        status: receipt.status,
        ...(receipt.status === "unknown" && receipt.platformMessageId !== undefined
          ? { platformMessageId: receipt.platformMessageId }
          : {}),
        error: detail,
        createdAt: this.#now().toISOString(),
      };
    } catch (error) {
      const message = errorMessageOf(error);
      this.#onWarning(`发送提示到 ${target.chatId} 异常：${message}`);

      return {
        id: randomUUID(),
        botId: target.botId,
        channel: target.channel,
        targetKey,
        status: "failed",
        error: message,
        createdAt: this.#now().toISOString(),
      };
    }
  }

  #recordOnly(input: {
    kind: LifecycleEventKind;
    reason: string;
    occurredAt: string;
    context: ExitContext;
    detail?: string;
    decision: LifecycleEventDecision;
  }): LifecycleNoticeReport {
    const event = this.#state.lifecycleEvents.record({
      id: randomUUID(),
      kind: input.kind,
      reason: input.reason,
      ...(input.context.serviceResult === undefined
        ? {}
        : { serviceResult: input.context.serviceResult }),
      ...(input.context.exitCode === undefined ? {} : { exitCode: input.context.exitCode }),
      ...(input.context.exitStatus === undefined ? {} : { exitStatus: input.context.exitStatus }),
      ...(input.context.invocationId === undefined
        ? {}
        : { invocationId: input.context.invocationId }),
      occurredAt: input.occurredAt,
      decision: input.decision,
      targetCount: 0,
      deliveredCount: 0,
      failedCount: 0,
      unknownCount: 0,
      ...(input.detail === undefined ? {} : { detail: input.detail }),
    });

    return { event, deliveries: [] };
  }

  #suppressedWithoutRecording(input: {
    kind: LifecycleEventKind;
    reason: string;
    occurredAt: string;
    context: ExitContext;
    detail?: string;
    decision: LifecycleEventDecision;
  }): LifecycleNoticeReport {
    return {
      event: {
        id: randomUUID(),
        kind: input.kind,
        reason: input.reason,
        ...(input.context.serviceResult === undefined
          ? {}
          : { serviceResult: input.context.serviceResult }),
        ...(input.context.exitCode === undefined ? {} : { exitCode: input.context.exitCode }),
        ...(input.context.exitStatus === undefined ? {} : { exitStatus: input.context.exitStatus }),
        ...(input.context.invocationId === undefined
          ? {}
          : { invocationId: input.context.invocationId }),
        occurredAt: input.occurredAt,
        decision: input.decision,
        targetCount: 0,
        deliveredCount: 0,
        failedCount: 0,
        unknownCount: 0,
        ...(input.detail === undefined ? {} : { detail: input.detail }),
      },
      deliveries: [],
    };
  }

  #withinCooldown(
    previous: LifecycleEventRecord | undefined,
    occurredAt: string,
    cooldownSeconds: number,
  ): boolean {
    if (previous === undefined || cooldownSeconds <= 0) {
      return false;
    }

    const previousMs = Date.parse(previous.occurredAt);
    const currentMs = Date.parse(occurredAt);

    if (Number.isNaN(previousMs) || Number.isNaN(currentMs)) {
      return false;
    }

    return currentMs - previousMs < cooldownSeconds * 1000;
  }
}

function groupTargetsByBot(targets: readonly DeliveryTarget[]): Map<string, DeliveryTarget[]> {
  const grouped = new Map<string, DeliveryTarget[]>();

  for (const target of targets) {
    const existing = grouped.get(target.botId);

    if (existing === undefined) {
      grouped.set(target.botId, [target]);
    } else {
      existing.push(target);
    }
  }

  return grouped;
}

async function raceWithTimeout<T>(
  work: () => Promise<T>,
  timeoutMs: number,
): Promise<{ timedOut: true } | { timedOut: false; value: T }> {
  let timer: ReturnType<typeof setTimeout> | undefined;

  try {
    const timeoutPromise = new Promise<{ timedOut: true }>((resolve) => {
      timer = setTimeout(() => resolve({ timedOut: true }), timeoutMs);
      timer.unref?.();
    });

    const workPromise = work().then((value) => ({ timedOut: false as const, value }));
    // 超时胜出后若底层请求稍后抛错，避免触发未捕获拒绝。
    workPromise.catch(() => undefined);

    return await Promise.race([workPromise, timeoutPromise]);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}

function errorMessageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
