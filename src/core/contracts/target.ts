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
