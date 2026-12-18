import { type Static, Type } from "typebox";
import { InteractionBlockSchema } from "./interaction.ts";
import { IdentifierSchema } from "./primitives.ts";

/** 进程本地文件来源，入站媒体必须使用这种方式。 */
export const LocalPathSourceSchema = Type.Object(
  {
    kind: Type.Literal("localPath"),
    path: Type.String({ minLength: 1 }),
  },
  { additionalProperties: false },
);

export type LocalPathSource = Static<typeof LocalPathSourceSchema>;

/**
 * 媒体引用。`url` 只接受 https，`platform` 用于渠道侧文件键，
 * `localPath` 用于进程本地文件。
 */
export const MediaSourceSchema = Type.Union([
  Type.Object(
    {
      kind: Type.Literal("url"),
      url: Type.String({ minLength: 1, pattern: "^https://" }),
    },
    { additionalProperties: false },
  ),
  Type.Object(
    { kind: Type.Literal("platform"), key: IdentifierSchema },
    { additionalProperties: false },
  ),
  LocalPathSourceSchema,
]);

export type MediaSource = Static<typeof MediaSourceSchema>;

/** 文本块。`markdown` 需要渠道具备 markdown 能力。 */
export const TextBlockSchema = Type.Object(
  {
    kind: Type.Literal("text"),
    text: Type.String({ minLength: 1 }),
    format: Type.Optional(Type.Union([Type.Literal("plain"), Type.Literal("markdown")])),
  },
  { additionalProperties: false },
);

export type TextBlock = Static<typeof TextBlockSchema>;

export const ImageBlockSchema = Type.Object(
  {
    kind: Type.Literal("image"),
    source: MediaSourceSchema,
    alt: Type.Optional(Type.String({ maxLength: 512 })),
  },
  { additionalProperties: false },
);

export type ImageBlock = Static<typeof ImageBlockSchema>;

export const FileBlockSchema = Type.Object(
  {
    kind: Type.Literal("file"),
    source: MediaSourceSchema,
    name: Type.String({ minLength: 1, maxLength: 256 }),
    mimeType: Type.Optional(Type.String({ minLength: 1, maxLength: 128 })),
    sizeBytes: Type.Optional(Type.Integer({ minimum: 0 })),
  },
  { additionalProperties: false },
);

export type FileBlock = Static<typeof FileBlockSchema>;

/**
 * 入站图片。适配器先把媒体下载到本地，网关再读取为 Base64，
 * 因此来源必须是 localPath 且必须提供 mimeType。
 */
export const InboundImageBlockSchema = Type.Object(
  {
    kind: Type.Literal("image"),
    source: LocalPathSourceSchema,
    mimeType: Type.String({ minLength: 1, maxLength: 128 }),
    alt: Type.Optional(Type.String({ maxLength: 512 })),
  },
  { additionalProperties: false },
);

export type InboundImageBlock = Static<typeof InboundImageBlockSchema>;

/** 入站文件。文件以本地路径加入模型输入文本。 */
export const InboundFileBlockSchema = Type.Object(
  {
    kind: Type.Literal("file"),
    source: LocalPathSourceSchema,
    name: Type.String({ minLength: 1, maxLength: 256 }),
    mimeType: Type.Optional(Type.String({ minLength: 1, maxLength: 128 })),
    sizeBytes: Type.Optional(Type.Integer({ minimum: 0 })),
  },
  { additionalProperties: false },
);

export type InboundFileBlock = Static<typeof InboundFileBlockSchema>;

/** 入站内容块。图片与文件只能引用本地路径。 */
export const InboundContentBlockSchema = Type.Union([
  TextBlockSchema,
  InboundImageBlockSchema,
  InboundFileBlockSchema,
]);

export type InboundContentBlock = Static<typeof InboundContentBlockSchema>;

/** 卡片标题的配色语义。 */
export const CardToneSchema = Type.Union([
  Type.Literal("info"),
  Type.Literal("success"),
  Type.Literal("warning"),
  Type.Literal("error"),
]);

export type CardTone = Static<typeof CardToneSchema>;

/** 卡片字段，标签与值成对展示。 */
export const CardFieldSchema = Type.Object(
  {
    label: Type.String({ minLength: 1, maxLength: 64 }),
    value: Type.String({ minLength: 1, maxLength: 1024 }),
  },
  { additionalProperties: false },
);

export type CardField = Static<typeof CardFieldSchema>;

/** 卡片段落，`markdown` 由渠道按自身语法渲染。 */
export const CardSectionSchema = Type.Object(
  {
    title: Type.Optional(Type.String({ minLength: 1, maxLength: 128 })),
    markdown: Type.String({ minLength: 1, maxLength: 8192 }),
  },
  { additionalProperties: false },
);

export type CardSection = Static<typeof CardSectionSchema>;

/** 两列对齐的条目：左列放命令或键名，右列放说明。 */
export const CardEntrySchema = Type.Object(
  {
    label: Type.String({ minLength: 1, maxLength: 256 }),
    value: Type.String({ minLength: 1, maxLength: 512 }),
  },
  { additionalProperties: false },
);

export type CardEntry = Static<typeof CardEntrySchema>;

/** 两列对齐列表。列宽按权重分配，各行左列宽度一致。 */
export const CardEntriesSchema = Type.Object(
  {
    title: Type.Optional(Type.String({ minLength: 1, maxLength: 128 })),
    rows: Type.Array(CardEntrySchema, { minItems: 1, maxItems: 30 }),
  },
  { additionalProperties: false },
);

export type CardEntries = Static<typeof CardEntriesSchema>;

/** 出站卡片块：标题加可选字段、对齐列表、段落与底部说明。 */
export const CardBlockSchema = Type.Object(
  {
    kind: Type.Literal("card"),
    title: Type.String({ minLength: 1, maxLength: 128 }),
    tone: Type.Optional(CardToneSchema),
    /** 整段 Markdown 正文，设置后按渠道的 Markdown 卡片渲染，支持标题与列表。 */
    markdown: Type.Optional(Type.String({ minLength: 1, maxLength: 30_000 })),
    fields: Type.Optional(Type.Array(CardFieldSchema, { maxItems: 24 })),
    entries: Type.Optional(CardEntriesSchema),
    sections: Type.Optional(Type.Array(CardSectionSchema, { maxItems: 12 })),
    footer: Type.Optional(Type.String({ minLength: 1, maxLength: 512 })),
  },
  { additionalProperties: false },
);

export type CardBlock = Static<typeof CardBlockSchema>;

/** 出站内容块。 */
export const ContentBlockSchema = Type.Union([
  TextBlockSchema,
  ImageBlockSchema,
  FileBlockSchema,
  CardBlockSchema,
]);

export type ContentBlock = Static<typeof ContentBlockSchema>;

/** 出站消息由内容块和交互块组成。 */
export const OutboundBlockSchema = Type.Union([ContentBlockSchema, InteractionBlockSchema]);

export type OutboundBlock = Static<typeof OutboundBlockSchema>;
