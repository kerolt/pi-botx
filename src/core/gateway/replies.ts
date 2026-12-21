import type {
  ReplyEntries,
  ReplyField,
  ReplySection,
  ReplyTone,
  StructuredReply,
} from "../contracts/reply.ts";

/** 构造回复的输入，字段、两列条目与段落都可省略。 */
export interface ReplyInput {
  title: string;
  tone?: ReplyTone;
  fields?: readonly ReplyField[];
  entries?: ReplyEntries;
  sections?: readonly ReplySection[];
  footer?: string;
}

/** 命令回复，未指定 tone 时使用普通信息配色。 */
export function commandReply(input: ReplyInput): StructuredReply {
  const reply: StructuredReply = {
    title: input.title,
    tone: input.tone ?? "info",
  };

  if (input.fields !== undefined && input.fields.length > 0) {
    reply.fields = [...input.fields];
  }

  if (input.entries !== undefined) {
    reply.entries = { ...input.entries, rows: [...input.entries.rows] };
  }

  if (input.sections !== undefined && input.sections.length > 0) {
    reply.sections = [...input.sections];
  }

  if (input.footer !== undefined) {
    reply.footer = input.footer;
  }

  return reply;
}

/** 操作成功的结果回复。 */
export function successReply(input: ReplyInput): StructuredReply {
  return commandReply({ ...input, tone: "success" });
}

/** 请求被拒绝或参数不合法的提示回复。 */
export function warningReply(input: ReplyInput): StructuredReply {
  return commandReply({ ...input, tone: "warning" });
}

/** 执行失败的提示回复。 */
export function errorReply(input: ReplyInput): StructuredReply {
  return commandReply({ ...input, tone: "error" });
}
