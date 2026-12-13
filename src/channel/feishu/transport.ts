import {
  type CardActionEvent,
  createLarkChannel,
  type LarkChannel,
  type LarkChannelOptions,
  type NormalizedMessage,
  normalizeCardAction,
  type RawCardActionEvent,
  type ResourceType,
  type SendInput,
  type SendOptions,
  type SendResult,
} from "@larksuiteoapi/node-sdk";

import { FeishuTransportError, toFeishuTransportError, withTransportError } from "./errors.js";

export interface FeishuStreamController {
  readonly messageId: string;
  append(chunk: string): Promise<void>;
  setContent(content: string): Promise<void>;
}

export interface FeishuTransportHandlers {
  message: (message: NormalizedMessage) => void | Promise<void>;
  /** 返回卡片时用于更新被点击的卡片。 */
  cardAction?: (event: CardActionEvent) => object | undefined | Promise<object | undefined>;
  error?: (error: unknown) => void;
  reconnecting?: () => void;
  reconnected?: () => void;
}

export interface FeishuMessageSender {
  senderId?: string;
  senderType?: string;
}

/** 机器人自身信息，用于自检结果展示。 */
export interface FeishuBotInfo {
  openId: string;
  name?: string;
}

/** 平台已注册的一条面板命令。 */
export interface FeishuSlashCommand {
  command: string;
  commandId: string;
  description?: string;
}

/** 应用级命令面板接口，SDK 没有对应的类型方法。 */
const SLASH_COMMAND_API = "/open-apis/application/v7/app_slash_commands";

/** SDK 的内部事件分发器，需要重新注册卡片回调才能返回更新后的卡片。 */
interface ChannelEventDispatcher {
  register(handles: Record<string, (event: unknown) => unknown>): unknown;
}

/**
 * 飞书传输层边界。生产环境始终包装官方 `LarkChannel`，
 * 测试不注入替代实现。
 */
export interface FeishuTransport {
  connect(): Promise<void>;
  disconnect(): Promise<void>;
  subscribe(handlers: FeishuTransportHandlers): () => void;
  send(to: string, input: SendInput, options?: SendOptions): Promise<SendResult>;
  stream(
    to: string,
    producer: (controller: FeishuStreamController) => Promise<void>,
    options?: SendOptions,
  ): Promise<SendResult>;
  /** 通过 im.v1.messageResource.get 读取聊天附件。 */
  downloadMessageResource(messageId: string, fileKey: string, type: ResourceType): Promise<Buffer>;
  /** 读取被回复消息的发送者，用于确认群聊回复针对当前 Bot。 */
  getMessage(messageId: string): Promise<FeishuMessageSender | undefined>;
  /** 给消息添加表情回复，返回 reaction_id。 */
  addReaction(messageId: string, emojiType: string): Promise<string>;
  /** 删除自己添加的表情回复。 */
  removeReaction(messageId: string, reactionId: string): Promise<void>;
  /** 更新已发送卡片的内容。 */
  /** 当前 Bot 的 open_id，来自 SDK 连接后的机器人身份。 */
  botOpenId(): string | undefined;
  /** 用最小权限接口读取机器人自身信息，校验凭据与网络。 */
  probeBot(): Promise<FeishuBotInfo>;
  /** 读取应用级命令面板的全部条目。 */
  listSlashCommands(): Promise<FeishuSlashCommand[]>;
  /** 新建一条面板命令，`command` 不带前导斜杠。 */
  createSlashCommand(command: string, description: string): Promise<void>;
  /** 按 command_id 更新面板命令的说明文字。 */
  updateSlashCommandDescription(commandId: string, description: string): Promise<void>;
  /** 按 command_id 删除面板命令。 */
  deleteSlashCommand(commandId: string): Promise<void>;
  connectionState?(): string | undefined;
}

export function createRealFeishuTransport(options: LarkChannelOptions): FeishuTransport {
  return wrapLarkChannel(createLarkChannel(options));
}

export function wrapLarkChannel(channel: LarkChannel): FeishuTransport {
  let cardAction: FeishuTransportHandlers["cardAction"];

  /** 卡片回调必须直接注册到 dispatcher，返回值才会作为回写卡片的响应。 */
  const registerCardAction = (): void => {
    if (cardAction === undefined) {
      return;
    }

    const dispatcher = (channel as unknown as { dispatcher: ChannelEventDispatcher }).dispatcher;

    dispatcher.register({
      "card.action.trigger": async (raw: unknown) => {
        const event = normalizeCardAction(raw as RawCardActionEvent, { includeRaw: true });

        return event === null ? undefined : await cardAction?.(event);
      },
    });
  };

  /**
   * 连接失败时 SDK 只 reject，不会关闭它自己创建的 WSClient。
   * 该实例仍带着自动重连，不主动关闭会留在后台反复建连。
   * 传 `force` 直接终止 socket，避免在失效路径上等待关闭。
   */
  const closeClient = (): void => {
    const client = (
      channel as unknown as { rawWsClient?: { close(options?: { force?: boolean }): void } }
    ).rawWsClient;

    client?.close({ force: true });
  };

  return {
    connect: async () => {
      try {
        await withTransportError("飞书连接", () => channel.connect());
      } catch (error) {
        closeClient();
        throw error;
      }

      // connect 会重新注册内置处理器，晚于连接注册才能接管卡片回调。
      registerCardAction();
    },
    disconnect: () => withTransportError("飞书断开", () => channel.disconnect()),
    subscribe: (handlers) => {
      cardAction = handlers.cardAction;
      const unsubscribe = channel.on({
        message: handlers.message,
        ...(handlers.error === undefined
          ? {}
          : {
              error: (error: unknown) =>
                handlers.error?.(toFeishuTransportError(error, "飞书渠道")),
            }),
        ...(handlers.reconnecting === undefined ? {} : { reconnecting: handlers.reconnecting }),
        ...(handlers.reconnected === undefined ? {} : { reconnected: handlers.reconnected }),
      });

      registerCardAction();

      return unsubscribe;
    },
    send: (to, input, options) =>
      withTransportError("飞书发送", () => channel.send(to, input, options)),
    stream: (to, producer, options) =>
      withTransportError("飞书流式发送", () =>
        channel.stream(to, { markdown: (controller) => producer(controller) }, options),
      ),
    downloadMessageResource: (messageId, fileKey, type) =>
      withTransportError("飞书读取消息资源", async () => {
        const response = await channel.rawClient.im.v1.messageResource.get({
          params: { type },
          path: { message_id: messageId, file_key: fileKey },
        });
        const chunks: Buffer[] = [];

        for await (const chunk of response.getReadableStream()) {
          chunks.push(Buffer.from(chunk as Uint8Array));
        }

        return Buffer.concat(chunks);
      }),
    getMessage: (messageId) =>
      withTransportError("飞书读取被回复消息", async () => {
        const response = await channel.rawClient.im.v1.message.get({
          path: { message_id: messageId },
        });
        const sender = response.data?.items?.[0]?.sender;

        return sender === undefined
          ? undefined
          : {
              ...(sender.id === undefined ? {} : { senderId: sender.id }),
              ...(sender.sender_type === undefined ? {} : { senderType: sender.sender_type }),
            };
      }),
    addReaction: (messageId, emojiType) =>
      withTransportError("飞书添加表情回复", async () => {
        const response = await channel.rawClient.im.v1.messageReaction.create({
          path: { message_id: messageId },
          data: { reaction_type: { emoji_type: emojiType } },
        });
        const reactionId = response.data?.reaction_id;

        if (reactionId === undefined || reactionId === "") {
          throw new Error("飞书表情回复接口没有返回 reaction_id");
        }

        return reactionId;
      }),
    removeReaction: (messageId, reactionId) =>
      withTransportError("飞书删除表情回复", async () => {
        await channel.rawClient.im.v1.messageReaction.delete({
          path: { message_id: messageId, reaction_id: reactionId },
        });
      }),
    botOpenId: () => channel.botIdentity?.openId,
    probeBot: () =>
      withTransportError("飞书自检", async () => {
        const response = await channel.rawClient.request<{
          code?: number;
          msg?: string;
          bot?: { open_id?: string; app_name?: string };
        }>({ url: "/open-apis/bot/v3/info", method: "GET" });
        const body = unwrapResponse(response);

        if (body.code !== 0) {
          throw new FeishuTransportError(
            `自检失败：${body.msg ?? "未知错误"}${body.code === undefined ? "" : `（平台码 ${body.code}）`}`,
            body.code === undefined ? {} : { code: body.code },
          );
        }

        const openId = body.bot?.open_id;

        if (openId === undefined || openId === "") {
          throw new FeishuTransportError("自检失败：飞书未返回机器人 open_id");
        }

        return {
          openId,
          ...(body.bot?.app_name === undefined ? {} : { name: body.bot.app_name }),
        };
      }),
    listSlashCommands: () =>
      withTransportError("飞书读取命令面板", async () => {
        const response = await channel.rawClient.request<unknown>({
          url: SLASH_COMMAND_API,
          method: "GET",
        });
        const data = slashCommandData(response, "读取命令面板");
        const items = Array.isArray(data.items) ? data.items : [];

        return items.flatMap((item) => {
          const command = slashCommandOf(item);

          return command === undefined ? [] : [command];
        });
      }),
    createSlashCommand: (command, description) =>
      withTransportError("飞书创建面板命令", async () => {
        const response = await channel.rawClient.request<unknown>({
          url: SLASH_COMMAND_API,
          method: "POST",
          data: { command, description: { default_value: description } },
        });
        slashCommandData(response, "创建面板命令");
      }),
    updateSlashCommandDescription: (commandId, description) =>
      withTransportError("飞书更新面板命令", async () => {
        const response = await channel.rawClient.request<unknown>({
          url: `${SLASH_COMMAND_API}/${encodeURIComponent(commandId)}`,
          method: "PATCH",
          data: { description: { default_value: description } },
        });
        slashCommandData(response, "更新面板命令");
      }),
    deleteSlashCommand: (commandId) =>
      withTransportError("飞书删除面板命令", async () => {
        const response = await channel.rawClient.request<unknown>({
          url: `${SLASH_COMMAND_API}/${encodeURIComponent(commandId)}`,
          method: "DELETE",
        });
        slashCommandData(response, "删除面板命令");
      }),
    connectionState: () => channel.getConnectionStatus()?.state,
  };
}

/**
 * 面板接口的响应体。平台把业务错误放在 `code` 与 `msg` 里，
 * HTTP 正常时也要检查；成功时数据在 `data` 中。
 */
function slashCommandData(response: unknown, action: string): Record<string, unknown> {
  const body = recordOf(response);

  if (body === undefined) {
    throw new FeishuTransportError(`${action}失败：飞书返回了无法解析的响应`);
  }

  const code = body.code;

  if (typeof code === "number" && code !== 0) {
    const detail = stringOf(body.msg) ?? "未知错误";

    throw new FeishuTransportError(`${action}失败：${detail}（平台码 ${code}）`, { code });
  }

  return recordOf(body.data) ?? body;
}

/** 把平台返回的一条面板命令转换为内部结构，缺字段时丢弃。 */
function slashCommandOf(item: unknown): FeishuSlashCommand | undefined {
  const record = recordOf(item);
  const command = stringOf(record?.command);
  const commandId = stringOf(record?.command_id);

  if (command === undefined || commandId === undefined) {
    return undefined;
  }

  const description = stringOf(recordOf(record?.description)?.default_value);

  return { command, commandId, ...(description === undefined ? {} : { description }) };
}

function recordOf(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null
    ? (value as Record<string, unknown>)
    : undefined;
}

function stringOf(value: unknown): string | undefined {
  return typeof value === "string" && value !== "" ? value : undefined;
}

/** HTTP 客户端可能直接返回响应体，也可能包在 `data` 中。 */
function unwrapResponse<T>(response: T | { data?: T }): T {
  if (typeof response === "object" && response !== null && "data" in response) {
    const data = (response as { data?: T }).data;

    if (data !== undefined) {
      return data;
    }
  }

  return response as T;
}
