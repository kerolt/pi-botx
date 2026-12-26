import { type Static, Type } from "typebox";
import { BotIdSchema, ChannelIdSchema, IdentifierSchema } from "./primitives.ts";
import { createParser } from "./validation.ts";

/**
 * 主动投递目标。字段与架构中的会话路由键一致：
 * botId + channel + tenantOrDomain + chatId + threadId。
 * 适配器负责把平台标识填入这些字段，网关只按该键定位 Pi Session。
 * 全部字段只接受稳定标识字符，控制字符和路由分隔符会被拒绝。
 */
export const DeliveryTargetSchema = Type.Object(
  {
    botId: BotIdSchema,
    channel: ChannelIdSchema,
    tenantOrDomain: IdentifierSchema,
    chatId: IdentifierSchema,
    threadId: Type.Optional(IdentifierSchema),
  },
  { additionalProperties: false },
);

export type DeliveryTarget = Static<typeof DeliveryTargetSchema>;

export const parseDeliveryTarget = createParser(DeliveryTargetSchema, "DeliveryTarget");

const KEY_SEPARATOR = "\u0001";

/**
 * 把投递目标展开为字符串键，用于会话绑定、队列归属和去重索引。
 * 缺少 threadId 时使用空字段，保持键的分段数量固定。
 */
export function deliveryTargetKey(target: DeliveryTarget): string {
  const segments = [
    target.botId,
    target.channel,
    target.tenantOrDomain,
    target.chatId,
    target.threadId ?? "",
  ];

  return segments.join(KEY_SEPARATOR);
}

/**
 * 聊天级键：群聊与私聊都按聊天归属，忽略话题标识。
 * 仍然保持五段，话题段为空字符串。
 */
export function deliveryChatKey(target: DeliveryTarget): string {
  const { threadId: _threadId, ...chatTarget } = target;

  return deliveryTargetKey(chatTarget);
}

/** 把五段投递目标键转换为聊天级键，末段话题替换为空字符串。 */
export function chatKeyOfTargetKey(targetKey: string): string {
  const segments = targetKey.split(KEY_SEPARATOR);

  if (segments.length !== 5) {
    throw new Error(`投递目标键必须是五段：${targetKey}`);
  }

  segments[4] = "";

  return segments.join(KEY_SEPARATOR);
}

/** 把五段投递目标键还原为投递目标，段数不符或字段不合法时抛出错误。 */
export function parseDeliveryTargetKey(targetKey: string): DeliveryTarget {
  const segments = targetKey.split(KEY_SEPARATOR);

  if (segments.length !== 5) {
    throw new Error(`投递目标键必须是五段：${targetKey}`);
  }

  const [botId, channel, tenantOrDomain, chatId, threadId] = segments;

  return parseDeliveryTarget({
    botId,
    channel,
    tenantOrDomain,
    chatId,
    ...(threadId === "" ? {} : { threadId }),
  });
}
