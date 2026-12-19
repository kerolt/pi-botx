import {
  assertOutboundSupported,
  type CardBlock,
  type ChannelAdapter,
  type DeliveryReceipt,
  type OutboundMessage,
  type StreamDeliveryOptions,
} from "../contracts/index.ts";
import { type InboundMessage, parseInboundMessage } from "../contracts/message.ts";
import { deliveryTargetKey } from "../contracts/target.ts";
import { cardToText } from "../gateway/cards.ts";
import type { GatewayEvent, TurnTerminalState } from "../gateway/events.ts";
import type { Gateway } from "../gateway/gateway.ts";
import type { StateStore } from "../state/store.ts";
import { interactionDeliveryOf } from "./interaction.ts";
import { StreamCommandQueue } from "./stream-queue.ts";

export interface DeliveryServiceOptions {
  state: StateStore;
  /** 按 Bot 查找渠道适配器。 */
  adapterFor: (botId: string) => ChannelAdapter | undefined;
}

interface StreamState {
  readonly queue: StreamCommandQueue;
  readonly promise: Promise<DeliveryReceipt>;
}

/** 回合处理期间挂在入站消息上的表情，飞书平台的表情类型标识。 */
const PROCESSING_REACTION = "OnIt";

interface TurnDeliveryContext {
  readonly message: ReturnType<typeof parseInboundMessage>;
  readonly adapter: ChannelAdapter;
  /** 命令回合不创建流，回复以整张卡片发送。 */
  readonly isCommand: boolean;
  text: string;
  card?: CardBlock;
  stream?: StreamState;
  /** 处理中表情的添加结果，收尾时据此撤销。 */
  reaction?: Promise<ReactionHandle | undefined>;
}

/** 已添加到入站消息上的处理中表情。 */
interface ReactionHandle {
  readonly messageId: string;
  readonly reactionId: string;
}

/**
 * 统一投递。订阅 GatewayEvent，把 Turn 的输出转换为渠道消息：
 * 支持流式的渠道在 turn_started 创建流，结束时关闭并保存回执；
 * 不支持的渠道在结束时发送完整文本。失败与取消附带明确通知。
 */
export class DeliveryService {
  readonly #state: StateStore;
  readonly #adapterFor: (botId: string) => ChannelAdapter | undefined;
  readonly #contexts = new Map<string, TurnDeliveryContext>();
  readonly #tasks = new Map<string, Promise<void>>();
  #unsubscribe: (() => void) | undefined;

  constructor(options: DeliveryServiceOptions) {
    this.#state = options.state;
    this.#adapterFor = options.adapterFor;
  }

  attach(gateway: Gateway): () => void {
    this.#unsubscribe?.();
    this.#unsubscribe = gateway.subscribe((event) => {
      void this.handle(event);
    });

    return () => {
      this.#unsubscribe?.();
      this.#unsubscribe = undefined;
    };
  }

  /**
   * 处理网关事件。返回的 Promise 代表本次投递，失败会以未处理拒绝
   * 暴露给调用方；成功后才从任务表删除。
   */
  async handle(event: GatewayEvent): Promise<void> {
    if (event.type === "turn_started") {
      this.#start(event.turnId);
      return;
    }

    if (event.type === "turn_event") {
      this.#update(event.turnId, event.event);
      return;
    }

    if (event.type === "turn_card") {
      this.#setCard(event.turnId, event.card);
      return;
    }

    if (event.type === "notice") {
      await this.#deliverNotice(event);
      return;
    }

    if (event.type === "interaction_request") {
      await this.#deliverInteraction(event);
      return;
    }

    const task = this.#finish(event.turnId, event.state, event.error);
    this.#tasks.set(event.turnId, task);

    try {
      await task;
    } finally {
      this.#tasks.delete(event.turnId);
    }
  }

  /** 控制命令回复：不属于回合，直接投递且不写回执。 */
  async #deliverNotice(event: Extract<GatewayEvent, { type: "notice" }>): Promise<void> {
    const adapter = this.#adapterFor(event.botId);

    if (adapter === undefined) {
      return;
    }

    const anchor = {
      ...(event.replyToMessageId === undefined ? {} : { replyToMessageId: event.replyToMessageId }),
      ...(event.target.threadId === undefined ? {} : { replyInThread: true }),
    };

    if (event.card !== undefined && adapter.capabilities.cards) {
      const message: OutboundMessage = {
        target: event.target,
        blocks: [event.card],
        ...anchor,
      };

      assertOutboundSupported(message, adapter.capabilities);
      await adapter.send(message);
      return;
    }

    if (adapter.capabilities.streaming && adapter.stream !== undefined) {
      const probe: OutboundMessage = {
        target: event.target,
        blocks: [{ kind: "text", text: " ", format: "plain" }],
      };
      assertOutboundSupported(probe, adapter.capabilities);

      await adapter.stream(
        event.target,
        async (controller) => {
          await controller.append(event.text);
        },
        anchor,
      );
      return;
    }

    const message: OutboundMessage = {
      target: event.target,
      blocks: [
        {
          kind: "text",
          text: event.text,
          format: adapter.capabilities.markdown ? "markdown" : "plain",
        },
      ],
      ...anchor,
    };

    assertOutboundSupported(message, adapter.capabilities);
    await adapter.send(message);
  }

  /**
   * 交互提问：渠道支持该交互类型时发卡片，否则发纯文本。
   * 两种形态互斥，同一条提问只会发送一次。
   */
  async #deliverInteraction(
    event: Extract<GatewayEvent, { type: "interaction_request" }>,
  ): Promise<void> {
    const adapter = this.#adapterFor(event.botId);

    if (adapter === undefined) {
      return;
    }

    const delivery = interactionDeliveryOf({
      request: event.request,
      target: event.target,
      capabilities: adapter.capabilities,
      fallbackText: event.fallbackText,
      ...(event.replyToMessageId === undefined ? {} : { replyToMessageId: event.replyToMessageId }),
      ...(event.target.threadId === undefined ? {} : { replyInThread: true }),
    });

    if (delivery.kind === "card") {
      assertOutboundSupported(delivery.message, adapter.capabilities);
      await adapter.send(delivery.message);
      return;
    }

    const message: OutboundMessage = {
      target: event.target,
      blocks: [
        {
          kind: "text",
          text: delivery.text,
          format: adapter.capabilities.markdown ? "markdown" : "plain",
        },
      ],
      ...(event.replyToMessageId === undefined ? {} : { replyToMessageId: event.replyToMessageId }),
      ...(event.target.threadId === undefined ? {} : { replyInThread: true }),
    };

    assertOutboundSupported(message, adapter.capabilities);
    await adapter.send(message);
  }

  /** 等待正在进行的投递完成，内部错误向上抛出。 */
  async drain(): Promise<void> {
    while (this.#tasks.size > 0) {
      await Promise.all(this.#tasks.values());
    }
  }

  #start(turnId: string): void {
    const turn = this.#state.turns.find(turnId);

    if (turn?.payloadJson === undefined) {
      return;
    }

    const adapter = this.#adapterFor(turn.botId);

    if (adapter === undefined) {
      return;
    }

    const message = parseInboundMessage(JSON.parse(turn.payloadJson));
    const context: TurnDeliveryContext = {
      message,
      adapter,
      isCommand: message.trigger.kind === "command",
      text: "",
    };

    if (message.messageId !== undefined) {
      context.reaction = this.#addProcessingReaction(adapter, message.messageId);
    }

    if (!context.isCommand && adapter.capabilities.streaming && adapter.stream !== undefined) {
      const probe: OutboundMessage = {
        target: message.target,
        blocks: [
          {
            kind: "text",
            text: " ",
            format: adapter.capabilities.markdown ? "markdown" : "plain",
          },
        ],
      };

      assertOutboundSupported(probe, adapter.capabilities);

      const queue = new StreamCommandQueue();
      const stream = adapter.stream.bind(adapter);
      const promise = stream(
        message.target,
        async (controller) => {
          for await (const command of queue.drain()) {
            if (command.kind === "append") {
              await controller.append(command.text);
            } else {
              await controller.setContent(command.text);
            }
          }
        },
        outboundAnchorOf(message),
      );

      context.stream = { queue, promise };
    }

    this.#contexts.set(turnId, context);
  }

  #update(turnId: string, event: Extract<GatewayEvent, { type: "turn_event" }>["event"]): void {
    if (event.type !== "text_delta") {
      return;
    }

    const context = this.#contexts.get(turnId);

    if (context === undefined) {
      return;
    }

    context.text += event.delta;
    context.stream?.queue.push({ kind: "append", text: event.delta });
  }

  #setCard(turnId: string, card: CardBlock): void {
    const context = this.#contexts.get(turnId);

    if (context === undefined) {
      return;
    }

    context.card = card;
  }

  async #finish(turnId: string, state: TurnTerminalState, error?: string): Promise<void> {
    const context = this.#contexts.get(turnId);

    if (context === undefined) {
      return;
    }

    this.#contexts.delete(turnId);

    try {
      const receipt =
        context.card === undefined
          ? await this.#deliver(context, composeFinalText(context.text, state, error))
          : await this.#deliverCard(context, finalCardOf(context.card, state, error));

      if (receipt === undefined) {
        return;
      }

      this.#saveReceipt(turnId, context, receipt);
    } finally {
      // 无论投递成败都撤销处理中表情，避免表情永久挂在用户消息上。
      await this.#removeProcessingReaction(context);
    }
  }

  /**
   * 在入站消息上添加处理中表情。失败不影响回合：
   * 表情是辅助信号，不能因为平台权限或频率限制阻断回答的投递。
   */
  async #addProcessingReaction(
    adapter: ChannelAdapter,
    messageId: string,
  ): Promise<ReactionHandle | undefined> {
    if (adapter.addReaction === undefined) {
      return undefined;
    }

    try {
      const reactionId = await adapter.addReaction(messageId, PROCESSING_REACTION);

      return { messageId, reactionId };
    } catch (error) {
      console.warn(`[pi-botx:delivery] 添加处理中表情失败：${String(error)}`);

      return undefined;
    }
  }

  /** 回答投递完毕后才撤销处理中表情。 */
  async #removeProcessingReaction(context: TurnDeliveryContext): Promise<void> {
    const handle = context.reaction === undefined ? undefined : await context.reaction;

    if (handle === undefined || context.adapter.removeReaction === undefined) {
      return;
    }

    try {
      await context.adapter.removeReaction(handle.messageId, handle.reactionId);
    } catch (error) {
      console.warn(`[pi-botx:delivery] 撤销处理中表情失败：${String(error)}`);
    }
  }

  /** 发送命令卡片；渠道不支持卡片时退为文本。 */
  async #deliverCard(
    context: TurnDeliveryContext,
    card: CardBlock,
  ): Promise<DeliveryReceipt | undefined> {
    if (context.stream !== undefined) {
      context.stream.queue.close();
      await context.stream.promise;
    }

    if (!context.adapter.capabilities.cards) {
      const fallback: OutboundMessage = {
        target: context.message.target,
        blocks: [
          {
            kind: "text",
            text: cardToText(card),
            format: context.adapter.capabilities.markdown ? "markdown" : "plain",
          },
        ],
        ...outboundAnchorOf(context.message),
      };

      assertOutboundSupported(fallback, context.adapter.capabilities);

      return context.adapter.send(fallback);
    }

    const message: OutboundMessage = {
      target: context.message.target,
      blocks: [card],
      ...outboundAnchorOf(context.message),
    };

    assertOutboundSupported(message, context.adapter.capabilities);

    return context.adapter.send(message);
  }

  async #deliver(
    context: TurnDeliveryContext,
    content: string,
  ): Promise<DeliveryReceipt | undefined> {
    if (context.stream !== undefined) {
      const suffix = content.slice(context.text.length);
      if (suffix !== "") {
        context.stream.queue.push({ kind: "append", text: suffix });
      }
      context.stream.queue.close();

      return context.stream.promise;
    }

    if (content === "") {
      return undefined;
    }

    const message: OutboundMessage = {
      target: context.message.target,
      blocks: [
        {
          kind: "text",
          text: content,
          format: context.adapter.capabilities.markdown ? "markdown" : "plain",
        },
      ],
      ...outboundAnchorOf(context.message),
    };

    assertOutboundSupported(message, context.adapter.capabilities);

    return context.adapter.send(message);
  }

  #saveReceipt(turnId: string, context: TurnDeliveryContext, receipt: DeliveryReceipt): void {
    const mapped = mapReceiptForStorage(receipt);

    this.#state.deliveryReceipts.insert({
      id: receipt.id,
      turnId,
      targetKey: deliveryTargetKey(context.message.target),
      botId: context.message.target.botId,
      channel: receipt.target.channel,
      ...mapped,
    });
  }
}

function finalCardOf(card: CardBlock, state: TurnTerminalState, error?: string): CardBlock {
  if (state === "succeeded") {
    return card;
  }

  return { ...card, tone: "error", footer: composeFinalText("", state, error) };
}

/**
 * 把投递回执映射为仓储字段。`unknown` 也保留已发出的平台消息 ID，
 * 便于人工核对而不触发自动重发。
 */
export function mapReceiptForStorage(receipt: DeliveryReceipt): {
  status: DeliveryReceipt["status"];
  platformMessageId?: string;
  error?: string;
} {
  const platformMessageId = receipt.status === "failed" ? undefined : receipt.platformMessageId;
  const error =
    receipt.status === "delivered"
      ? undefined
      : [receipt.error?.code, receipt.error?.message]
          .filter((part) => part !== undefined)
          .join(" ");

  return {
    status: receipt.status,
    ...(platformMessageId === undefined || platformMessageId === "" ? {} : { platformMessageId }),
    ...(error === undefined || error === "" ? {} : { error }),
  };
}

/**
 * 出站引用锚点。话题回复使用入站消息 ID 作为锚点并在话题内回复，
 * 其他情况引用入站消息或它原本回复的消息。
 */
export function outboundAnchorOf(message: InboundMessage): StreamDeliveryOptions {
  const anchor = message.messageId ?? message.replyToMessageId;

  if (anchor === undefined) {
    return {};
  }

  return {
    replyToMessageId: anchor,
    ...(message.conversation.type === "topic" ? { replyInThread: true } : {}),
  };
}

export function composeFinalText(text: string, state: TurnTerminalState, error?: string): string {
  if (state === "succeeded") {
    return text;
  }

  // 错误原因已经是一句面向用户的提示时直接使用，不再叠加前缀。
  const reason = error === undefined || error.trim() === "" ? undefined : error;
  const notice = state === "cancelled" ? "已取消执行。" : (reason ?? "执行失败：未知错误");

  return text === "" ? notice : `${text}\n\n${notice}`;
}
