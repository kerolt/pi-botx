import { type Static, Type } from "typebox";
import {
  type InboundContentBlock,
  InboundContentBlockSchema,
  OutboundBlockSchema,
} from "./blocks.ts";
import { IdentifierSchema, IsoTimestampSchema, MessageActorSchema } from "./primitives.ts";
import { DeliveryTargetSchema } from "./target.ts";
import { createParser } from "./validation.ts";

/** 会话类型。私聊、群聊和话题分别对应独立的 Pi Session。 */
export const ChatTypeSchema = Type.Union([
  Type.Literal("direct"),
  Type.Literal("group"),
  Type.Literal("topic"),
]);

export type ChatType = Static<typeof ChatTypeSchema>;

export const ConversationInfoSchema = Type.Object(
  {
    type: ChatTypeSchema,
    title: Type.Optional(Type.String({ minLength: 1, maxLength: 256 })),
  },
  { additionalProperties: false },
);

export type ConversationInfo = Static<typeof ConversationInfoSchema>;

/**
 * 消息触发通道的原因，网关据此执行访问策略。
 * `command` 必须携带命令名；`reply` 表示用户直接回复机器人消息；
 * 其余类型不得携带命令名。
 */
/**
 * 命令可由群聊的 @机器人 或直接回复触发。`via` 记录经渠道确认的来源，
 * 供网关的群聊鉴权使用。
 */
export const InboundTriggerSchema = Type.Union([
  Type.Object({ kind: Type.Literal("direct") }, { additionalProperties: false }),
  Type.Object({ kind: Type.Literal("mention") }, { additionalProperties: false }),
  Type.Object({ kind: Type.Literal("reply") }, { additionalProperties: false }),
  Type.Object(
    {
      kind: Type.Literal("command"),
      command: Type.String({ minLength: 2, maxLength: 64, pattern: "^/[A-Za-z0-9_-]+$" }),
      via: Type.Optional(Type.Union([Type.Literal("mention"), Type.Literal("reply")])),
    },
    { additionalProperties: false },
  ),
]);

export type InboundTrigger = Static<typeof InboundTriggerSchema>;

/**
 * 入站消息。适配器完成平台无关转换后交给网关，
 * 网关按 `eventId` 持久去重，按 `target` 定位会话。
 */
export const InboundMessageSchema = Type.Object(
  {
    eventId: IdentifierSchema,
    /** 平台消息 ID。出站回复时作为话题内的合法锚点。 */
    messageId: Type.Optional(IdentifierSchema),
    target: DeliveryTargetSchema,
    conversation: ConversationInfoSchema,
    sender: MessageActorSchema,
    blocks: Type.Array(InboundContentBlockSchema, { minItems: 1, maxItems: 64 }),
    mentions: Type.Array(MessageActorSchema, { maxItems: 64 }),
    trigger: InboundTriggerSchema,
    receivedAt: IsoTimestampSchema,
    replyToMessageId: Type.Optional(IdentifierSchema),
    raw: Type.Optional(Type.Unknown()),
  },
  { additionalProperties: false },
);

export type InboundMessage = Static<typeof InboundMessageSchema>;

/**
 * 出站消息。投递目标同时携带 Bot、渠道、租户、聊天和话题，
 * 避免消息本体与目标出现不一致。
 */
export const OutboundMessageSchema = Type.Object(
  {
    target: DeliveryTargetSchema,
    blocks: Type.Array(OutboundBlockSchema, { minItems: 1, maxItems: 64 }),
    /** 被引用的平台消息 ID。话题回复中使用同一个锚点开新回复。 */
    replyToMessageId: Type.Optional(IdentifierSchema),
    /** 在话题内回复时所有内容都进入话题。 */
    replyInThread: Type.Optional(Type.Boolean()),
  },
  { additionalProperties: false },
);

export type OutboundMessage = Static<typeof OutboundMessageSchema>;

export const parseInboundMessage = createParser(InboundMessageSchema, "InboundMessage");
export const parseOutboundMessage = createParser(OutboundMessageSchema, "OutboundMessage");
export type { InboundContentBlock };
