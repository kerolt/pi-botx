import { type Static, Type } from "typebox";

/** 回复的配色语义。 */
export const ReplyToneSchema = Type.Union([
  Type.Literal("info"),
  Type.Literal("success"),
  Type.Literal("warning"),
  Type.Literal("error"),
]);

export type ReplyTone = Static<typeof ReplyToneSchema>;

/** 回复字段，标签与值成对展示。 */
export const ReplyFieldSchema = Type.Object(
  {
    label: Type.String({ minLength: 1, maxLength: 64 }),
    value: Type.String({ minLength: 1, maxLength: 1024 }),
  },
  { additionalProperties: false },
);

export type ReplyField = Static<typeof ReplyFieldSchema>;

/** 回复段落，`markdown` 由渠道按自身语法渲染。 */
export const ReplySectionSchema = Type.Object(
  {
    title: Type.Optional(Type.String({ minLength: 1, maxLength: 128 })),
    markdown: Type.String({ minLength: 1, maxLength: 8192 }),
  },
  { additionalProperties: false },
);

export type ReplySection = Static<typeof ReplySectionSchema>;

/** 两列条目的单行：左列放命令或键名，右列放说明。 */
export const ReplyEntrySchema = Type.Object(
  {
    label: Type.String({ minLength: 1, maxLength: 256 }),
    value: Type.String({ minLength: 1, maxLength: 512 }),
  },
  { additionalProperties: false },
);

export type ReplyEntry = Static<typeof ReplyEntrySchema>;

/** 两列条目列表。列宽按权重分配，各行左列宽度一致。 */
export const ReplyEntriesSchema = Type.Object(
  {
    title: Type.Optional(Type.String({ minLength: 1, maxLength: 128 })),
    rows: Type.Array(ReplyEntrySchema, { minItems: 1, maxItems: 30 }),
  },
  { additionalProperties: false },
);

export type ReplyEntries = Static<typeof ReplyEntriesSchema>;

/** 平台无关的结构化回复：标题加可选字段、条目、段落与底部说明。 */
export interface StructuredReply {
  title: string;
  tone?: ReplyTone;
  /** 整段 Markdown 正文，支持标题与列表。 */
  markdown?: string;
  fields?: ReplyField[];
  entries?: ReplyEntries;
  sections?: ReplySection[];
  footer?: string;
}
