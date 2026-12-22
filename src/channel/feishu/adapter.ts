import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { extname, join } from "node:path";
import type {
  CardActionEvent,
  NormalizedMessage,
  ResourceType,
  SendInput,
  SendOptions,
} from "@larksuiteoapi/node-sdk";
import { Domain, LarkChannelError, type LarkChannelOptions } from "@larksuiteoapi/node-sdk";
import { fileTypeFromBuffer } from "file-type";
import type {
  ChannelAdapter,
  ChannelAdapterContext,
  ChannelCapabilities,
  ChannelCommandPanelReport,
  ChannelCommandSpec,
  ChannelConnectionState,
  ChannelCredentials,
  ChannelProbeResult,
  ChannelStatus,
  ChannelStreamController,
  ChannelStreamProducer,
  DeliveryReceipt,
  DeliveryTarget,
  InboundContentBlock,
  InboundMessage,
  InboundTrigger,
  InteractionAnswer,
  MediaSource,
  OutboundMessage,
  StreamDeliveryOptions,
} from "../../core/contracts/index.ts";
import { ContractError } from "../../core/contracts/validation.ts";
import type { Bot } from "../../core/domain/bot.ts";
import {
  buildContentCard,
  buildInteractionCard,
  buildInteractionResultCard,
  buildMarkdownCard,
  cardCallbackResponse,
  cardInputOf,
  parseCardActionValue,
  parseCardFormResponse,
} from "./card.ts";
import { FeishuTransportError } from "./errors.ts";
import { reconcileSlashPanel } from "./slash-panel.ts";
import { createRealFeishuTransport, type FeishuTransport } from "./transport.ts";

const CHANNEL_ID = "feishu";
const FALLBACK_TENANT = "feishu";
const FALLBACK_MIME = "application/octet-stream";

export interface FeishuAdapterOptions {
  /** 入站媒体下载目录，实际文件位于 `<mediaDir>/<botId>/`。 */
  mediaDir: string;
  /** 关闭流式时使用整段消息发送。 */
  streaming?: boolean;
}

interface RawMessageFields {
  eventId?: string;
  tenantKey?: string;
  senderIsBot?: boolean;
}

/** 出站多块消息中的一步发送。 */
export interface OutboundSendStep {
  readonly input: SendInput;
  readonly replyTo?: string;
  readonly replyInThread?: boolean;
}

/** 飞书渠道适配器。入站使用 SDK 标准化结果，出站使用官方 Stream 能力。 */
export class FeishuChannelAdapter implements ChannelAdapter {
  readonly capabilities: ChannelCapabilities;
  readonly #bot: Bot;
  readonly #mediaDir: string;
  readonly #transport: FeishuTransport;
  #context: ChannelAdapterContext | undefined;
  #unsubscribe: (() => void) | undefined;
  #state: ChannelConnectionState = "disconnected";
  #detail: string | undefined;

  constructor(bot: Bot, credentials: ChannelCredentials, options: FeishuAdapterOptions) {
    this.#bot = bot;
    this.#mediaDir = options.mediaDir;
    // 渠道支持卡片，Bot 配置可关闭；关闭后连流式一起退为整段文本。
    const cards = bot.cards !== false;

    this.capabilities = {
      channel: CHANNEL_ID,
      threads: true,
      streaming: (bot.streaming ?? options.streaming ?? true) && cards,
      markdown: true,
      cards,
      media: { image: true, file: true },
      interactions: ["confirm", "select", "text"],
    };

    this.#transport = createRealFeishuTransport(transportOptions(credentials));
  }

  get botId(): string {
    return this.#bot.id;
  }

  async start(context: ChannelAdapterContext): Promise<void> {
    this.#context = context;
    this.#unsubscribe = this.#transport.subscribe({
      message: async (message) => {
        const inbound = await this.convertInbound(message);
        await this.#context?.onInboundMessage(inbound);
      },
      cardAction: async (event) => this.#handleCardAction(event),
      error: (error) => {
        this.#state = "failed";
        this.#detail = errorMessageOf(error);
        console.error(`[feishu] 渠道错误：${this.#detail}`);
      },
      reconnecting: () => {
        this.#state = "connecting";
      },
      reconnected: () => {
        this.#state = "connected";
        this.#detail = undefined;
      },
    });

    await this.#transport.connect();
    this.#state = "connected";
    this.#detail = undefined;
  }

  async stop(): Promise<void> {
    this.#unsubscribe?.();
    this.#unsubscribe = undefined;
    await this.#transport.disconnect();
    this.#state = "disconnected";
  }

  /**
   * 切网后旧 socket 的源地址已失效，只能关闭再重新建连。
   * 订阅关系保留，不重复注册入站处理器。
   */
  async reconnect(): Promise<void> {
    this.#state = "connecting";
    this.#detail = undefined;

    try {
      await this.#transport.disconnect();
      await this.#transport.connect();
      this.#state = "connected";
    } catch (error) {
      this.#state = "failed";
      this.#detail = errorMessageOf(error);
      throw error;
    }
  }

  /** 用最小权限接口读取机器人自身信息，不要求已连接。 */
  async probe(): Promise<ChannelProbeResult> {
    const info = await this.#transport.probeBot();

    return {
      ok: true,
      detail: `机器人 ${info.openId}${info.name === undefined ? "" : `（${info.name}）`}`,
    };
  }

  /**
   * 把命令清单对账到应用级命令面板。同步与连接状态解耦：
   * 不发消息，也不改变 `#state`。
   */
  async syncCommands(commands: readonly ChannelCommandSpec[]): Promise<ChannelCommandPanelReport> {
    return reconcileSlashPanel(
      {
        list: () => this.#transport.listSlashCommands(),
        create: (command, description) => this.#transport.createSlashCommand(command, description),
        updateDescription: (commandId, description) =>
          this.#transport.updateSlashCommandDescription(commandId, description),
        remove: (commandId) => this.#transport.deleteSlashCommand(commandId),
      },
      commands,
    );
  }

  /**
   * 卡片按钮回答：转换成 `InteractionAnswer` 交给网关。
   * 返回的结果卡片由回调响应带回，直接替换被点击的卡片。
   */
  async #handleCardAction(event: CardActionEvent): Promise<object | undefined> {
    const answer = convertCardAction(event);

    if (answer === undefined) {
      console.warn(`[feishu] 忽略无法解析的卡片回调：${event.messageId}`);
      return undefined;
    }

    const context = this.#context;

    if (context === undefined) {
      console.warn(`[feishu] 卡片回调缺少适配器上下文：${event.messageId}`);
      return undefined;
    }

    const outcome = await context.onInteractionAnswer(answer);
    console.info(`[feishu] 卡片回调 ${answer.requestId}：${outcome.kind}`);

    return cardCallbackResponse(buildInteractionResultCard(outcome));
  }

  status(): ChannelStatus {
    return {
      state: this.#state,
      ...(this.#detail === undefined ? {} : { detail: this.#detail }),
      updatedAt: new Date().toISOString(),
    };
  }

  /** 把 SDK 标准化消息转换为统一入站消息，媒体先下载到本地。 */
  async convertInbound(message: NormalizedMessage): Promise<InboundMessage> {
    const raw = readRawFields(message.raw);
    const blocks = await this.#convertBlocks(message);
    const text = message.content.trim();

    if ((message.rawContentType === "text" || message.rawContentType === "post") && text !== "") {
      blocks.unshift({ kind: "text", text });
    }

    if (blocks.length === 0) {
      blocks.push({ kind: "text", text: text === "" ? `[${message.rawContentType}]` : text });
    }

    return {
      eventId: raw.eventId ?? message.messageId,
      // 入站消息自身 ID 与被引用消息 ID 分开保存。
      messageId: message.messageId,
      target: {
        botId: this.#bot.id,
        channel: CHANNEL_ID,
        tenantOrDomain: raw.tenantKey ?? FALLBACK_TENANT,
        chatId: message.chatId,
        ...(message.threadId === undefined ? {} : { threadId: message.threadId }),
      },
      conversation: {
        type:
          message.chatType === "p2p"
            ? "direct"
            : message.threadId === undefined
              ? "group"
              : "topic",
      },
      sender: {
        id: message.senderId,
        ...(message.senderName === undefined ? {} : { name: message.senderName }),
        isBot: raw.senderIsBot ?? false,
      },
      blocks,
      mentions: message.mentions.map((mention) => ({
        id: mention.openId ?? mention.userId ?? mention.key,
        ...(mention.name === undefined ? {} : { name: mention.name }),
        isBot: mention.isBot ?? false,
      })),
      trigger: await this.#triggerOf(message, text),
      receivedAt: new Date(message.createTime).toISOString(),
      ...(message.replyToMessageId === undefined
        ? {}
        : { replyToMessageId: message.replyToMessageId }),
      raw: message.raw,
    };
  }

  async send(message: OutboundMessage): Promise<DeliveryReceipt> {
    this.#assertTarget(message.target);
    let platformMessageId: string | undefined;

    try {
      const steps = buildOutboundSendSteps(message);

      for (const step of steps) {
        const result = await this.#transport.send(
          message.target.chatId,
          step.input,
          sendOptionsOf(step),
        );
        platformMessageId ??= result.messageId;
      }

      if (platformMessageId === undefined) {
        throw new Error("出站消息没有可发送的内容块");
      }

      return this.#delivered(message.target, platformMessageId);
    } catch (error) {
      if (platformMessageId !== undefined) {
        // 部分块已发出，结果无法回滚，禁止自动重发。
        return unknownReceipt(message.target, platformMessageId, error);
      }

      return failureReceipt(message.target, error);
    }
  }

  async stream(
    target: DeliveryTarget,
    producer: ChannelStreamProducer,
    options: StreamDeliveryOptions = {},
  ): Promise<DeliveryReceipt> {
    this.#assertTarget(target);

    try {
      const result = await this.#transport.stream(
        target.chatId,
        (controller) => producer(wrapController(controller)),
        sendOptionsOf({
          input: { text: "" },
          ...(options.replyToMessageId === undefined ? {} : { replyTo: options.replyToMessageId }),
          ...(options.replyInThread === true ? { replyInThread: true } : {}),
        }),
      );

      return this.#delivered(target, result.messageId);
    } catch (error) {
      return failureReceipt(target, error);
    }
  }

  async addReaction(messageId: string, emojiType: string): Promise<string> {
    return await this.#transport.addReaction(messageId, emojiType);
  }

  async removeReaction(messageId: string, reactionId: string): Promise<void> {
    await this.#transport.removeReaction(messageId, reactionId);
  }

  /** 即时切换流式：下一个回合按新能力选择发送方式，现有连接不受影响。 */
  setStreaming(enabled: boolean): void {
    this.capabilities.streaming = enabled && this.capabilities.cards;
  }

  /** 发起网络请求前校验投递目标属于当前 Bot。 */
  #assertTarget(target: DeliveryTarget): void {
    if (target.botId !== this.#bot.id) {
      throw new ContractError("投递目标与当前 Bot 不一致", [
        `目标 Bot：${target.botId}，当前 Bot：${this.#bot.id}`,
      ]);
    }

    if (target.channel !== CHANNEL_ID) {
      throw new ContractError("投递目标与当前渠道不一致", [
        `目标渠道：${target.channel}，当前渠道：${CHANNEL_ID}`,
      ]);
    }
  }

  async #convertBlocks(message: NormalizedMessage): Promise<InboundContentBlock[]> {
    const blocks: InboundContentBlock[] = [];
    const directory = join(this.#mediaDir, this.#bot.id);

    for (const [index, resource] of message.resources.entries()) {
      const type: ResourceType = resource.type === "image" ? "image" : "file";
      const buffer = await this.#transport.downloadMessageResource(
        message.messageId,
        resource.fileKey,
        type,
      );
      const detected = await fileTypeFromBuffer(buffer);
      const originalName = resource.fileName ?? `${resource.type}-${resource.fileKey}`;
      const extension = detected?.ext ?? extname(originalName).replace(/^\./, "");
      const suffix =
        extension === "" || originalName.toLowerCase().endsWith(`.${extension.toLowerCase()}`)
          ? ""
          : `.${extension}`;
      // 文件名只使用经过处理的平台输入，不直接使用未过滤字符。
      const safeName = sanitizeName(
        originalName === "" ? `${resource.type}-${index}` : originalName,
      );
      const fileName = `${sanitizeName(message.messageId)}-${index}-${safeName}${suffix}`;
      const localPath = join(directory, fileName);

      await mkdir(directory, { recursive: true, mode: 0o700 });
      await writeFile(localPath, buffer, { mode: 0o600 });

      if (resource.type === "image") {
        blocks.push({
          kind: "image",
          source: { kind: "localPath", path: localPath },
          mimeType: detected?.mime ?? FALLBACK_MIME,
        });
      } else {
        blocks.push({
          kind: "file",
          source: { kind: "localPath", path: localPath },
          name: safeName,
          ...(detected === undefined ? {} : { mimeType: detected.mime }),
          sizeBytes: buffer.length,
        });
      }
    }

    return blocks;
  }

  async #triggerOf(message: NormalizedMessage, text: string): Promise<InboundTrigger> {
    const command = /^(\/[A-Za-z0-9_-]+)/.exec(text)?.[1];
    const source = await this.#sourceOf(message);

    if (command !== undefined) {
      return {
        kind: "command",
        command,
        ...(source === undefined ? {} : { via: source }),
      };
    }

    if (message.replyToMessageId !== undefined) {
      if (message.chatType === "p2p") {
        return { kind: "reply" };
      }

      // 群聊回复必须确认被回复消息来自当前 Bot，否则继续检查是否 @机器人。
      if (source === "reply") {
        return { kind: "reply" };
      }

      if (message.mentionedBot) {
        return { kind: "mention" };
      }

      return { kind: "direct" };
    }

    return message.chatType === "group" && message.mentionedBot
      ? { kind: "mention" }
      : { kind: "direct" };
  }

  /** 渠道确认的触发来源：直接回复当前 Bot，或 @机器人。 */
  async #sourceOf(message: NormalizedMessage): Promise<"mention" | "reply" | undefined> {
    if (
      message.replyToMessageId !== undefined &&
      (await this.#isReplyToBot(message.replyToMessageId))
    ) {
      return "reply";
    }

    return message.mentionedBot ? "mention" : undefined;
  }

  async #isReplyToBot(messageId: string): Promise<boolean> {
    const botOpenId = this.#transport.botOpenId();

    if (botOpenId === undefined) {
      return false;
    }

    try {
      const replied = await this.#transport.getMessage(messageId);

      return replied?.senderId === botOpenId;
    } catch {
      return false;
    }
  }

  #delivered(target: DeliveryTarget, platformMessageId: string): DeliveryReceipt {
    return {
      id: randomUUID(),
      target,
      status: "delivered",
      platformMessageId,
      createdAt: new Date().toISOString(),
    };
  }
}

/** 把统一出站消息转换为平台发送步骤，只有第一块携带回复目标。 */
/**
 * 把统一出站消息转换为平台发送步骤。
 * 话题回复的每一块都留在原话题内，并使用入站消息 ID 作为锚点；
 * 非话题消息只有第一块引用目标消息。
 */
export function buildOutboundSendSteps(message: OutboundMessage): OutboundSendStep[] {
  const inThread = message.replyInThread === true && message.replyToMessageId !== undefined;

  return message.blocks.map((block, index) => {
    const shouldReply = inThread || index === 0;

    if (!shouldReply || message.replyToMessageId === undefined) {
      return { input: sendInputOf(block) };
    }

    return {
      input: sendInputOf(block),
      replyTo: message.replyToMessageId,
      ...(inThread ? { replyInThread: true } : {}),
    };
  });
}

function sendOptionsOf(step: OutboundSendStep): SendOptions | undefined {
  if (step.replyTo === undefined) {
    return undefined;
  }

  return {
    replyTo: step.replyTo,
    ...(step.replyInThread === true ? { replyInThread: true } : {}),
  };
}

function transportOptions(credentials: ChannelCredentials): LarkChannelOptions {
  const appId = credentials.appId;
  const appSecret = credentials.appSecret;

  if (
    typeof appId !== "string" ||
    appId === "" ||
    typeof appSecret !== "string" ||
    appSecret === ""
  ) {
    throw new Error("飞书凭据必须包含 appId 与 appSecret");
  }

  return {
    appId,
    appSecret,
    ...(credentials.tenantBrand === "lark" ? { domain: Domain.Lark } : {}),
    includeRawEvent: true,
    // 服务端下发 30 秒一次 ping，pong 通常在毫秒级返回。
    // 10 秒内没有入站帧就判定链路失效并终止 socket，让 SDK 进入重连。
    wsConfig: { pingTimeout: 10 },
    safety: { chatQueue: { enabled: false } },
    policy: { dmMode: "open", requireMention: false, respondToMentionAll: true },
    // 投递结果未知时不自动重发，由网关与人工处理。
    outbound: { retry: { maxAttempts: 1 } },
  };
}

function readRawFields(raw: unknown): RawMessageFields {
  if (typeof raw !== "object" || raw === null) {
    return {};
  }

  const record = raw as Record<string, unknown>;
  const sender = record.sender;

  return {
    ...(typeof record.event_id === "string" ? { eventId: record.event_id } : {}),
    ...(typeof record.tenant_key === "string" ? { tenantKey: record.tenant_key } : {}),
    ...(typeof sender === "object" &&
    sender !== null &&
    (sender as Record<string, unknown>).sender_type === "app"
      ? { senderIsBot: true }
      : {}),
  };
}

function sendInputOf(block: OutboundMessage["blocks"][number]): SendInput {
  switch (block.kind) {
    case "text":
      return block.format === "markdown" ? { markdown: block.text } : { text: block.text };
    case "image":
      return { image: { source: mediaSourceOf(block.source) } };
    case "file":
      return { file: { source: mediaSourceOf(block.source), fileName: block.name } };
    case "interaction":
      return { card: buildInteractionCard(cardInputOf(block)) };
    case "card":
      return {
        card: block.markdown === undefined ? buildContentCard(block) : buildMarkdownCard(block),
      };
  }
}

/** 把 SDK 的卡片回调事件转换为统一的回答。非本应用的结构返回 undefined。 */
export function convertCardAction(
  event: CardActionEvent,
  now: () => Date = () => new Date(),
): InteractionAnswer | undefined {
  const parsed = parseCardActionValue(event.action.value);

  if (parsed === undefined) {
    return undefined;
  }

  const response = parsed.piImResponse ?? parseCardFormResponse(event.raw);

  if (response === undefined) {
    return undefined;
  }

  return {
    requestId: parsed.piImRequestId,
    answeredBy: { id: event.operator.openId, isBot: false },
    response,
    answeredAt: now().toISOString(),
  };
}

function mediaSourceOf(source: MediaSource): string {
  if (source.kind === "localPath") {
    return source.path;
  }

  if (source.kind === "url") {
    return source.url;
  }

  throw new Error("飞书出站媒体只支持本地路径或 URL");
}

function wrapController(controller: {
  readonly messageId: string;
  append(chunk: string): Promise<void>;
  setContent(content: string): Promise<void>;
}): ChannelStreamController {
  let text = "";

  return {
    messageId: controller.messageId,
    append: async (chunk) => {
      // 飞书 SDK 会合并重叠文本。传入完整前缀可保留模型输出的重复片段。
      text += chunk;
      await controller.append(text);
    },
    setContent: async (content) => {
      text = content;
      await controller.setContent(text);
    },
  };
}

function failureReceipt(target: DeliveryTarget, error: unknown): DeliveryReceipt {
  const base = {
    id: randomUUID(),
    target,
    createdAt: new Date().toISOString(),
  };
  const detail = errorDetailOf(error);

  if (error instanceof LarkChannelError) {
    const definite =
      error.code === "permission_denied" ||
      error.code === "format_error" ||
      error.code === "upload_failed" ||
      error.code === "target_revoked" ||
      error.code === "ssrf_blocked";

    return definite
      ? { ...base, status: "failed", error: detail }
      : { ...base, status: "unknown", error: detail };
  }

  return { ...base, status: "failed", error: detail };
}

function unknownReceipt(
  target: DeliveryTarget,
  platformMessageId: string,
  error: unknown,
): DeliveryReceipt {
  return {
    id: randomUUID(),
    target,
    status: "unknown",
    platformMessageId,
    error: errorDetailOf(error),
    createdAt: new Date().toISOString(),
  };
}

/** 失败回执中的错误信息，只保留转换后的说明与平台码。 */
export function errorDetailOf(error: unknown): { code?: string; message: string } {
  if (error instanceof FeishuTransportError) {
    return {
      ...(error.code === undefined ? {} : { code: String(error.code) }),
      message: error.message,
    };
  }

  if (error instanceof LarkChannelError) {
    return { code: error.code, message: error.message };
  }

  return { message: errorMessageOf(error) };
}

function errorMessageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function sanitizeName(name: string): string {
  return name.replace(/[^A-Za-z0-9._-]/g, "_");
}
