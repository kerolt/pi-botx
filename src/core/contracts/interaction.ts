import { type Static, Type } from "typebox";
import {
  BotIdSchema,
  IdentifierSchema,
  IsoTimestampSchema,
  MessageActorSchema,
} from "./primitives.ts";
import { DeliveryTargetSchema } from "./target.ts";
import { createParser } from "./validation.ts";

/** 用户在消息平台侧需要给出的回答类型。 */
export const InteractionKindSchema = Type.Union([
  Type.Literal("confirm"),
  Type.Literal("select"),
  Type.Literal("text"),
]);

export type InteractionKind = Static<typeof InteractionKindSchema>;

export const InteractionOptionSchema = Type.Object(
  {
    id: IdentifierSchema,
    label: Type.String({ minLength: 1, maxLength: 128 }),
    description: Type.Optional(Type.String({ minLength: 1, maxLength: 512 })),
  },
  { additionalProperties: false },
);

export type InteractionOption = Static<typeof InteractionOptionSchema>;

/** 确认型请求，附带自定义按钮文案。 */
export const ConfirmInteractionSchema = Type.Object(
  {
    kind: Type.Literal("confirm"),
    approveLabel: Type.Optional(Type.String({ minLength: 1, maxLength: 64 })),
    rejectLabel: Type.Optional(Type.String({ minLength: 1, maxLength: 64 })),
  },
  { additionalProperties: false },
);

/** 选择型请求，用户在给定选项中选择一项或多项。 */
export const SelectInteractionSchema = Type.Object(
  {
    kind: Type.Literal("select"),
    options: Type.Array(InteractionOptionSchema, { minItems: 1, maxItems: 20 }),
    multiple: Type.Optional(Type.Boolean()),
  },
  { additionalProperties: false },
);

/** 文本型请求，用户输入自由文本。 */
export const TextInteractionSchema = Type.Object(
  {
    kind: Type.Literal("text"),
    placeholder: Type.Optional(Type.String({ maxLength: 256 })),
    multiline: Type.Optional(Type.Boolean()),
    maxLength: Type.Optional(Type.Integer({ minimum: 1, maximum: 4096 })),
  },
  { additionalProperties: false },
);

export const InteractionInputSchema = Type.Union([
  ConfirmInteractionSchema,
  SelectInteractionSchema,
  TextInteractionSchema,
]);

export type InteractionInput = Static<typeof InteractionInputSchema>;

const interactionBlockProperties = {
  kind: Type.Literal("interaction"),
  requestId: IdentifierSchema,
  prompt: Type.String({ minLength: 1, maxLength: 4096 }),
  input: InteractionInputSchema,
  expiresAt: Type.Optional(IsoTimestampSchema),
};

/** 出站消息中的交互块，由适配器渲染为按钮、选择列表或输入框。 */
export const InteractionBlockSchema = Type.Object(interactionBlockProperties, {
  additionalProperties: false,
});

export type InteractionBlock = Static<typeof InteractionBlockSchema>;

/**
 * 需要用户回答的请求。网关持久化后异步等待回答，
 * 因此除交互块内容外还记录 Bot、投递目标和创建时间。
 */
export const InteractionRequestSchema = Type.Object(
  {
    ...interactionBlockProperties,
    botId: BotIdSchema,
    target: DeliveryTargetSchema,
    createdAt: IsoTimestampSchema,
  },
  { additionalProperties: false },
);

export type InteractionRequest = Static<typeof InteractionRequestSchema>;

/** 用户在消息平台提交的回答。 */
export const InteractionResponseSchema = Type.Union([
  Type.Object(
    { kind: Type.Literal("confirm"), approved: Type.Boolean() },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      kind: Type.Literal("select"),
      optionIds: Type.Array(IdentifierSchema, { minItems: 1, maxItems: 20 }),
    },
    { additionalProperties: false },
  ),
  Type.Object(
    { kind: Type.Literal("text"), text: Type.String({ minLength: 1, maxLength: 4096 }) },
    { additionalProperties: false },
  ),
  Type.Object(
    { kind: Type.Literal("cancelled"), reason: Type.Optional(Type.String({ maxLength: 256 })) },
    { additionalProperties: false },
  ),
]);

export type InteractionResponse = Static<typeof InteractionResponseSchema>;

/** 一次交互回答的完整记录，包含回答者与回答时间。 */
export const InteractionAnswerSchema = Type.Object(
  {
    requestId: IdentifierSchema,
    answeredBy: MessageActorSchema,
    response: InteractionResponseSchema,
    answeredAt: IsoTimestampSchema,
  },
  { additionalProperties: false },
);

export type InteractionAnswer = Static<typeof InteractionAnswerSchema>;

/** 一次交互回答的结果，供适配器判断是否更新卡片。 */
export const InteractionAnswerOutcomeSchema = Type.Union([
  Type.Object(
    {
      kind: Type.Literal("answered"),
      requestId: IdentifierSchema,
      /** 提问正文，卡片更新后回显，方便回顾当时的提问。 */
      prompt: Type.String({ minLength: 1, maxLength: 4096 }),
      /** 回答摘要，卡片更新时展示。 */
      summary: Type.String({ maxLength: 512 }),
    },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      kind: Type.Literal("rejected"),
      requestId: Type.Optional(IdentifierSchema),
      prompt: Type.Optional(Type.String({ minLength: 1, maxLength: 4096 })),
      reason: Type.String({ minLength: 1, maxLength: 512 }),
    },
    { additionalProperties: false },
  ),
]);

export type InteractionAnswerOutcome = Static<typeof InteractionAnswerOutcomeSchema>;

export const parseInteractionRequest = createParser(InteractionRequestSchema, "InteractionRequest");
export const parseInteractionResponse = createParser(
  InteractionResponseSchema,
  "InteractionResponse",
);
export const parseInteractionAnswer = createParser(InteractionAnswerSchema, "InteractionAnswer");
