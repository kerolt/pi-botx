import { type Static, Type } from "typebox";
import {
  BotIdSchema,
  ChannelIdSchema,
  IdentifierSchema,
  IsoTimestampSchema,
  PersonaPresetIdSchema,
} from "../contracts/primitives.js";
import { createParser } from "../contracts/validation.js";

/** 凭据引用名。真正的凭据值存放在 `credentials.json`，不进入普通配置。 */
export const CredentialRefSchema = Type.String({
  minLength: 1,
  maxLength: 128,
  pattern: "^[a-z0-9][a-z0-9_-]*$",
});

/** 模型引用。Bot 省略 model 时继承 Pi 默认模型。 */
export const ModelRefSchema = Type.Object(
  {
    provider: Type.String({ minLength: 1, maxLength: 64, pattern: "^[a-z][a-z0-9-]*$" }),
    id: Type.String({ minLength: 1, maxLength: 128 }),
  },
  { additionalProperties: false },
);

export type ModelRef = Static<typeof ModelRefSchema>;

/** 命令权限，`*` 表示允许全部命令。 */
export const CommandPermissionSchema = Type.Object(
  {
    allow: Type.Array(Type.String({ minLength: 1, maxLength: 64 }), { maxItems: 64 }),
  },
  { additionalProperties: false },
);

/** 机器人群聊触发规则。 */
export const GroupTriggerSchema = Type.Object(
  {
    requireMention: Type.Boolean(),
    respondToBots: Type.Boolean(),
  },
  { additionalProperties: false },
);

export type GroupTrigger = Static<typeof GroupTriggerSchema>;

/**
 * 访问策略。私聊、群聊和命令都使用白名单，
 * 未列入白名单的发送者不会触发 Turn。
 */
export const AccessPolicySchema = Type.Object(
  {
    admins: Type.Array(IdentifierSchema, { maxItems: 64 }),
    directUsers: Type.Array(IdentifierSchema, { maxItems: 256 }),
    groups: Type.Array(IdentifierSchema, { maxItems: 256 }),
    commands: CommandPermissionSchema,
    groupTrigger: GroupTriggerSchema,
  },
  { additionalProperties: false },
);

export type AccessPolicy = Static<typeof AccessPolicySchema>;

/** 扩展清单项，写法见 ADR 0025。 */
export const ExtensionPatternSchema = Type.String({
  minLength: 1,
  maxLength: 256,
  pattern: "^\\S(?:.*\\S)?$",
});

/** 同一会话忙碌时的处理方式。插话使用 Pi 的 steering 机制。 */
export const BusyStrategySchema = Type.Union([Type.Literal("queue"), Type.Literal("steer")]);

export type BusyStrategy = Static<typeof BusyStrategySchema>;

/**
 * 一个消息平台机器人实例的配置。
 * 工作区路径决定 Pi 的文件工具范围和项目资源发现范围。
 */
export const BotSchema = Type.Object(
  {
    id: BotIdSchema,
    name: Type.String({ minLength: 1, maxLength: 128 }),
    channel: ChannelIdSchema,
    credentialRef: CredentialRefSchema,
    personaId: PersonaPresetIdSchema,
    model: Type.Optional(ModelRefSchema),
    workspace: Type.String({ minLength: 1, maxLength: 4096, pattern: "^/" }),
    /** 渠道支持卡片时是否使用卡片；省略时为启用。 */
    cards: Type.Optional(Type.Boolean()),
    /**
     * 是否使用流式回复；省略时为启用。
     * 关闭后整段回答生成完毕才发送，消息创建发生在结尾。
     */
    streaming: Type.Optional(Type.Boolean()),
    access: AccessPolicySchema,
    /**
     * 该 Bot 额外加载的 Pi 扩展，与 `runtime.extensions` 合并。
     * 省略或为空时继承全局清单；两级都为空表示不限制。
     */
    extensions: Type.Optional(Type.Array(ExtensionPatternSchema, { maxItems: 64 })),
    busyStrategy: BusyStrategySchema,
    enabled: Type.Boolean(),
    createdAt: Type.Optional(IsoTimestampSchema),
    updatedAt: Type.Optional(IsoTimestampSchema),
  },
  { additionalProperties: false },
);

export type Bot = Static<typeof BotSchema>;

/**
 * 配置加载后补充的默认值。访问策略默认拒绝所有发送者，
 * 需要显式列入白名单才能使用机器人。
 */
export function defaultAccessPolicy(): AccessPolicy {
  return {
    admins: [],
    directUsers: [],
    groups: [],
    commands: { allow: [] },
    groupTrigger: { requireMention: true, respondToBots: false },
  };
}

export const parseBot = createParser(BotSchema, "Bot");
