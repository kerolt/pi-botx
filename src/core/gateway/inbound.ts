import { randomUUID } from "node:crypto";
import { type InboundMessage, parseInboundMessage } from "../contracts/message.ts";
import { deliveryTargetKey } from "../contracts/target.ts";
import type { Bot } from "../domain/bot.ts";
import type { StateStore } from "../state/store.ts";
import { type AccessRejectionReason, evaluateAccess } from "./access.ts";

export type InboundRejectionReason =
  | "unknown_bot"
  | "bot_disabled"
  | "duplicate"
  | AccessRejectionReason;

/** 被接受为一个待执行回合。 */
export interface TurnAcceptance {
  accepted: true;
  kind: "turn";
  turnId: string;
  targetKey: string;
  immediate?: boolean;
}

export type InboundAcceptance =
  | TurnAcceptance
  | {
      accepted: true;
      kind: "interaction";
      /** 等待回答的回合；请求不在回合内产生时为空字符串。 */
      turnId: string;
      targetKey: string;
      requestId: string;
      /** 解析成功则为 true；解析失败时只回提示，请求仍等待。 */
      answered: boolean;
    }
  | { accepted: false; reason: InboundRejectionReason; detail: string };

export interface InboundServiceOptions {
  bots: ReadonlyMap<string, Bot>;
  state: StateStore;
  /** 任务落库后通知调度器。 */
  onAccepted: () => void;
  /**
   * 判断是否需要立即执行（例如 /stop 与 /steer）。
   * 立即命令只做去重与副作用，不进入串行队列。
   */
  isImmediate?: (message: InboundMessage) => boolean;
  onImmediate?: (message: InboundMessage, turnId: string) => void;
  /** 等待中的交互请求，存在时非命令消息被视为回答。 */
  findPendingInteraction: (targetKey: string) => { requestId: string } | undefined;
  /** 把消息当作交互回答处理，返回是否已结算。 */
  answerInteraction: (message: InboundMessage) => {
    requestId: string;
    turnId: string;
    answered: boolean;
  };
}

/**
 * 入站处理：校验 Bot 与访问策略、持久去重、保存完整入站消息并入队。
 * 业务拒绝返回 `accepted: false`，适配器错误仍由 Schema 校验抛出。
 */
export class InboundService {
  readonly #bots: ReadonlyMap<string, Bot>;
  readonly #state: StateStore;
  readonly #onAccepted: () => void;
  readonly #isImmediate: (message: InboundMessage) => boolean;
  readonly #onImmediate: (message: InboundMessage, turnId: string) => void;
  readonly #findPendingInteraction: (targetKey: string) => { requestId: string } | undefined;
  readonly #answerInteraction: (message: InboundMessage) => {
    requestId: string;
    turnId: string;
    answered: boolean;
  };

  constructor(options: InboundServiceOptions) {
    this.#bots = options.bots;
    this.#state = options.state;
    this.#onAccepted = options.onAccepted;
    this.#isImmediate = options.isImmediate ?? (() => false);
    this.#onImmediate = options.onImmediate ?? (() => {});
    this.#findPendingInteraction = options.findPendingInteraction;
    this.#answerInteraction = options.answerInteraction;
  }

  accept(raw: unknown): InboundAcceptance {
    const message = parseInboundMessage(raw);
    const bot = this.#bots.get(message.target.botId);

    if (bot === undefined) {
      return reject("unknown_bot", `Bot 不存在：${message.target.botId}`);
    }

    if (!bot.enabled) {
      return reject("bot_disabled", `Bot 已停用：${bot.id}`);
    }

    const targetKey = deliveryTargetKey(message.target);
    // 命令不当作交互回答；其余消息在存在等待中请求时按回答处理。
    const pending =
      message.trigger.kind === "command" ? undefined : this.#findPendingInteraction(targetKey);
    const decision = evaluateAccess(bot, message, {
      skipMentionCheck: pending !== undefined,
    });

    if (!decision.allowed) {
      return reject(decision.reason, decision.detail);
    }

    const turnId = randomUUID();
    const immediate = pending === undefined && this.#isImmediate(message);

    const accepted = this.#state.transaction(() => {
      const inserted = this.#state.inboundEvents.insert({
        botId: message.target.botId,
        eventId: message.eventId,
        targetKey,
        receivedAt: message.receivedAt,
        conversationType: message.conversation.type,
      });

      if (!inserted) {
        return false;
      }

      // 交互回答不创建 Turn，只记录去重消息。
      if (pending !== undefined) {
        return true;
      }

      this.#state.turns.enqueue({
        id: turnId,
        botId: message.target.botId,
        eventId: message.eventId,
        targetKey,
        createdAt: message.receivedAt,
        payloadJson: JSON.stringify(message),
        ...(immediate ? { state: "cancelled" as const } : {}),
      });

      return true;
    });

    if (!accepted) {
      return reject("duplicate", `事件已接受：${message.eventId}`);
    }

    if (pending !== undefined) {
      const result = this.#answerInteraction(message);

      return {
        accepted: true,
        kind: "interaction",
        turnId: result.turnId,
        targetKey,
        requestId: result.requestId,
        answered: result.answered,
      };
    }

    if (immediate) {
      this.#onImmediate(message, turnId);

      return { accepted: true, kind: "turn", turnId, targetKey, immediate: true };
    }

    this.#onAccepted();

    return { accepted: true, kind: "turn", turnId, targetKey };
  }
}

function reject(reason: InboundRejectionReason, detail: string): InboundAcceptance {
  return { accepted: false, reason, detail };
}
