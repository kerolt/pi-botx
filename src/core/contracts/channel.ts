import { type Static, Type } from "typebox";
import type { Bot } from "../domain/bot.ts";
import type { DeliveryReceipt } from "./delivery.ts";
import type {
  InteractionAnswer,
  InteractionAnswerOutcome,
  InteractionKind,
} from "./interaction.ts";
import type { InboundMessage, OutboundMessage } from "./message.ts";
import type { ChannelNoticeClient } from "./notice.ts";
import { ChannelIdSchema, IsoTimestampSchema } from "./primitives.ts";
import type { DeliveryTarget } from "./target.ts";
import { ContractError, createParser } from "./validation.ts";

/**
 * 渠道能力声明。网关在投递前据此拦截不支持的内容，
 * 缺少对应能力时适配器不会收到该类型的内容块。
 */
export const ChannelCapabilitiesSchema = Type.Object(
  {
    channel: ChannelIdSchema,
    threads: Type.Boolean(),
    streaming: Type.Boolean(),
    markdown: Type.Boolean(),
    cards: Type.Boolean(),
    media: Type.Object(
      {
        image: Type.Boolean(),
        file: Type.Boolean(),
      },
      { additionalProperties: false },
    ),
    interactions: Type.Array(
      Type.Union([Type.Literal("confirm"), Type.Literal("select"), Type.Literal("text")]),
      { maxItems: 3 },
    ),
    maxTextLength: Type.Optional(Type.Integer({ minimum: 1 })),
  },
  { additionalProperties: false },
);

export type ChannelCapabilities = Static<typeof ChannelCapabilitiesSchema>;

/** 渠道连接状态。供 `status` 和 `doctor` 判断服务能否收发消息。 */
export const ChannelConnectionStateSchema = Type.Union([
  Type.Literal("disconnected"),
  Type.Literal("connecting"),
  Type.Literal("connected"),
  Type.Literal("failed"),
]);

export type ChannelConnectionState = Static<typeof ChannelConnectionStateSchema>;

/** 渠道连接状态快照，`detail` 用于放置失败原因等简短说明。 */
export const ChannelStatusSchema = Type.Object(
  {
    state: ChannelConnectionStateSchema,
    detail: Type.Optional(Type.String({ minLength: 1, maxLength: 1024 })),
    updatedAt: IsoTimestampSchema,
  },
  { additionalProperties: false },
);

export type ChannelStatus = Static<typeof ChannelStatusSchema>;

/** 凭据键值。由凭据文件解析得到，不写入状态库，也不进入日志。 */
export type ChannelCredentials = Readonly<Record<string, string>>;

/** 凭据条目的原始值：字面字符串或环境变量引用。 */
export type ChannelCredentialValues = Readonly<Record<string, string | { env: string }>>;

/**
 * 适配器启动上下文。适配器只向网关上报归一化后的事件，
 * 鉴权、去重和队列都由网关负责。
 */
export interface ChannelAdapterContext {
  readonly bot: Bot;
  readonly credentials: ChannelCredentials;
  readonly onInboundMessage: (message: InboundMessage) => Promise<void>;
  readonly onInteractionAnswer: (answer: InteractionAnswer) => Promise<InteractionAnswerOutcome>;
}

/** 渠道流式控制器。平台必须提供追加与整体替换两种能力。 */
export interface ChannelStreamController {
  readonly messageId: string;
  /** 追加新的文本片段。 */
  append(chunk: string): Promise<void>;
  setContent(content: string): Promise<void>;
}

/** 流式生产者。适配器创建平台流后调用生产者，由投递层驱动内容。 */
export type ChannelStreamProducer = (controller: ChannelStreamController) => Promise<void>;

export interface StreamDeliveryOptions {
  replyToMessageId?: string;
  replyInThread?: boolean;
}

/** 渠道自检结果。 */
export interface ChannelProbeResult {
  ok: boolean;
  detail: string;
}

/** 渠道原生命令面板的条目。`name` 不带前导斜杠。 */
export interface ChannelCommandSpec {
  name: string;
  description: string;
}

/** 单条面板指令同步失败的原因。 */
export interface ChannelCommandPanelFailure {
  command: string;
  reason: string;
}

/** 一次面板对账的结果，`failed` 记录未生效的条目。 */
export interface ChannelCommandPanelReport {
  added: string[];
  updated: string[];
  removed: string[];
  failed: ChannelCommandPanelFailure[];
}

/**
 * 消息渠道适配器。每个适配器对应一个 Bot 连接，
 * 负责平台协议与统一消息模型之间的双向转换。
 */
export interface ChannelAdapter {
  readonly capabilities: ChannelCapabilities;
  start(context: ChannelAdapterContext): Promise<void>;
  stop(): Promise<void>;
  /** 返回当前连接状态，不触发网络请求。 */
  status(): ChannelStatus;
  /**
   * 按当前网络重建连接：关闭旧连接后重新建立。
   * 失败时抛出并保留失败原因，调用方按尽力而为处理。
   */
  reconnect?(): Promise<void>;
  send(message: OutboundMessage): Promise<DeliveryReceipt>;
  /** 创建平台流并执行生产者；渠道不支持流式时可以不实现。 */
  stream?(
    target: DeliveryTarget,
    producer: ChannelStreamProducer,
    options?: StreamDeliveryOptions,
  ): Promise<DeliveryReceipt>;
  /**
   * 给一条平台消息添加表情回复，返回平台分配的表情回复 ID。
   * 用于在回合处理期间给出不刷屏的状态提示。
   */
  addReaction?(messageId: string, emojiType: string): Promise<string>;
  /** 删除自己添加的表情回复，按 ID 精确删除，不影响他人的表情。 */
  removeReaction?(messageId: string, reactionId: string): Promise<void>;
  /**
   * 即时切换流式能力，不重建连接。
   * 渠道不支持卡片时强制关闭，避免出现无法渲染的流。
   */
  setStreaming?(enabled: boolean): void;
  /**
   * 用真实凭据做一次最小权限的平台调用，不要求适配器已经连接。
   * 失败时抛出带平台错误码与说明的错误。
   */
  probe?(): Promise<ChannelProbeResult>;
  /**
   * 把支持的命令同步到平台原生面板；渠道没有面板时不实现。
   * 失败时抛出，调用方按尽力而为处理，不影响连接状态。
   */
  syncCommands?(commands: readonly ChannelCommandSpec[]): Promise<ChannelCommandPanelReport>;
}

export interface ChannelOnboardingOptions {
  signal: AbortSignal;
  onQRCodeReady(info: { url: string; expireIn: number }): void;
  onStatusChange(info: { status: string; interval?: number }): void;
}

export interface ChannelOnboardingResult {
  credentials: ChannelCredentials;
  /** 平台侧应用标识，用于识别扫码结果与已有 Bot 的对应关系。 */
  applicationId: string;
  scanUserOpenId: string;
  tenantBrand: string;
  suggestedBotId: string;
}

/** 渠道注册入口与终端展示信息。 */
export interface ChannelOnboarding {
  readonly channel: string;
  readonly label: string;
  readonly connectionHint?: string;
  /** 从已存凭据读出平台应用标识；凭据缺少该字段或改用环境变量引用时返回 undefined。 */
  applicationIdOf(credentials: ChannelCredentialValues): string | undefined;
  register(options: ChannelOnboardingOptions): Promise<ChannelOnboardingResult>;
}

/** 静态渠道注册表中的工厂。 */
export interface ChannelAdapterFactory {
  readonly channel: string;
  create(bot: Bot, credentials: ChannelCredentials): ChannelAdapter;
  /**
   * 创建生命周期提示客户端，仅使用 Bot 配置与凭据，不建立接收连接。
   * 渠道不支持独立发送提示时省略该方法，core 跳过该渠道并记录。
   */
  createNoticeClient?(bot: Bot, credentials: ChannelCredentials): ChannelNoticeClient;
}

export const parseChannelCapabilities = createParser(
  ChannelCapabilitiesSchema,
  "ChannelCapabilities",
);

export const parseChannelStatus = createParser(ChannelStatusSchema, "ChannelStatus");

/**
 * 校验一条出站消息是否落在渠道能力范围内。
 * 投递层在调用适配器之前执行，避免适配器各自重复判断。
 */
export function assertOutboundSupported(
  message: OutboundMessage,
  capabilities: ChannelCapabilities,
): void {
  const problems: string[] = [];

  if (message.target.channel !== capabilities.channel) {
    problems.push(`消息渠道 ${message.target.channel} 与适配器渠道 ${capabilities.channel} 不一致`);
  }

  if (message.target.threadId !== undefined && !capabilities.threads) {
    problems.push("渠道不支持话题线程");
  }

  for (const block of message.blocks) {
    switch (block.kind) {
      case "text":
        if (block.format === "markdown" && !capabilities.markdown) {
          problems.push("渠道不支持 markdown");
        }
        if (
          capabilities.maxTextLength !== undefined &&
          block.text.length > capabilities.maxTextLength
        ) {
          problems.push(`文本长度 ${block.text.length} 超过渠道上限 ${capabilities.maxTextLength}`);
        }
        break;
      case "image":
        if (!capabilities.media.image) {
          problems.push("渠道不支持图片");
        }
        break;
      case "file":
        if (!capabilities.media.file) {
          problems.push("渠道不支持文件");
        }
        break;
      case "interaction":
        if (!capabilities.cards) {
          problems.push("渠道不支持卡片");
          break;
        }

        assertInteractionSupported(block.input.kind, capabilities, problems);
        break;
      case "card":
        if (!capabilities.cards) {
          problems.push("渠道不支持卡片");
        }
        break;
    }
  }

  if (problems.length > 0) {
    throw new ContractError("出站消息超出渠道能力", problems);
  }
}

function assertInteractionSupported(
  kind: InteractionKind,
  capabilities: ChannelCapabilities,
  problems: string[],
): void {
  if (!capabilities.interactions.includes(kind)) {
    problems.push(`渠道不支持 ${kind} 交互`);
  }
}
