import { randomUUID } from "node:crypto";
import {
  createLarkChannel,
  Domain,
  type LarkChannel,
  LarkChannelError,
  type LarkChannelOptions,
  type SendInput,
  type SendResult,
} from "@larksuiteoapi/node-sdk";
import type {
  ChannelCredentials,
  ChannelNoticeClient,
  DeliveryReceipt,
  DeliveryTarget,
  LifecycleNotice,
  ReplyTone,
} from "../../core/contracts/index.ts";
import { ContractError } from "../../core/contracts/validation.ts";
import type { Bot } from "../../core/domain/bot.ts";
import { errorDetailOf } from "./adapter.ts";
import { buildMarkdownCard } from "./card.ts";
import { withTransportError } from "./errors.ts";

const CHANNEL_ID = "feishu";

/** 飞书提示客户端的底层发送接口，默认包装官方 `LarkChannel` HTTP 出站能力。 */
export interface FeishuNoticeTransport {
  send(chatId: string, input: SendInput): Promise<SendResult>;
  close?(): Promise<void>;
}

/** 根据提示语义确定飞书卡片配色。 */
export function noticeToneOf(notice: LifecycleNotice): ReplyTone {
  if (notice.kind === "start") {
    return "success";
  }

  return notice.reason === "graceful_stop" ? "warning" : "error";
}

/** 将平台无关的 `LifecycleNotice` 转换为飞书发送载荷。 */
export function buildFeishuNoticeInput(notice: LifecycleNotice, cards: boolean): SendInput {
  const body = notice.lines.join("\n");

  if (cards) {
    return {
      card: buildMarkdownCard({
        kind: "card",
        title: notice.title,
        tone: noticeToneOf(notice),
        markdown: body,
      }),
    };
  }

  return {
    markdown: body === "" ? `**${notice.title}**` : `**${notice.title}**\n\n${body}`,
  };
}

/** 飞书生命周期提示客户端。仅通过 HTTP 接口发送，不建立 WebSocket 连接。 */
export class FeishuNoticeClient implements ChannelNoticeClient {
  readonly #bot: Bot;
  readonly #cards: boolean;
  readonly #transport: FeishuNoticeTransport;

  constructor(bot: Bot, transport: FeishuNoticeTransport) {
    this.#bot = bot;
    this.#cards = bot.cards !== false;
    this.#transport = transport;
  }

  async send(target: DeliveryTarget, notice: LifecycleNotice): Promise<DeliveryReceipt> {
    this.#assertTarget(target);

    try {
      const input = buildFeishuNoticeInput(notice, this.#cards);
      const result = await this.#transport.send(target.chatId, input);

      return {
        id: randomUUID(),
        target,
        status: "delivered",
        platformMessageId: result.messageId,
        createdAt: new Date().toISOString(),
      };
    } catch (error) {
      return noticeFailureReceipt(target, error);
    }
  }

  async close(): Promise<void> {
    await this.#transport.close?.();
  }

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
}

/** 创建基于飞书官方 SDK HTTP 出站的生命周期提示客户端。 */
export function createFeishuNoticeClient(
  bot: Bot,
  credentials: ChannelCredentials,
): FeishuNoticeClient {
  const channel = createLarkChannel(noticeChannelOptions(credentials));

  return new FeishuNoticeClient(bot, wrapNoticeChannel(channel));
}

function noticeChannelOptions(credentials: ChannelCredentials): LarkChannelOptions {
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
    safety: { chatQueue: { enabled: false } },
    outbound: { retry: { maxAttempts: 1 } },
  };
}

function wrapNoticeChannel(channel: LarkChannel): FeishuNoticeTransport {
  return {
    send: (chatId, input) =>
      withTransportError("飞书生命周期提示发送", () => channel.send(chatId, input)),
    close: async () => {
      // 释放 SDK 构造时创建的 SafetyPipeline 内部资源，避免短生命周期进程滞留。
      const safety = (channel as unknown as { safety?: { dispose?(): Promise<void> | void } })
        .safety;
      await safety?.dispose?.();
    },
  };
}

function noticeFailureReceipt(target: DeliveryTarget, error: unknown): DeliveryReceipt {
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
