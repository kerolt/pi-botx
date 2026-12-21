import type { CardBlock } from "../../core/contracts/blocks.ts";
import type {
  InteractionAnswerOutcome,
  InteractionBlock,
  InteractionInput,
  InteractionRequest,
  InteractionResponse,
} from "../../core/contracts/interaction.ts";
import { parseInteractionResponse } from "../../core/contracts/interaction.ts";
import type { ReplyField, ReplyTone } from "../../core/contracts/reply.ts";

/** 卡片构造只关心交互块字段，请求与出站块共用同一结构。 */ export type InteractionCardInput = Pick<
  InteractionRequest,
  "requestId" | "prompt" | "input" | "expiresAt"
>;

/** 按钮回调写入卡片的 `value`。 */
export interface CardActionValue {
  piImRequestId: string;
  piImResponse: InteractionResponse;
}

interface CardActionButton {
  tag: "button";
  text: { tag: "plain_text"; content: string };
  type: "primary" | "default" | "danger";
  value: CardActionValue;
}

type CardElement =
  | { tag: "div"; text: { tag: "lark_md"; content: string } }
  | { tag: "action"; actions: CardActionButton[] }
  | { tag: "note"; elements: Array<{ tag: "plain_text"; content: string }> };

export interface InteractionCard {
  config: { update_multi: boolean };
  header: { title: { tag: "plain_text"; content: string } };
  elements: CardElement[];
}

export const CARD_TITLE = "需要你回答";
export const CARD_ANSWERED_TITLE = "已记录回答";
export const CARD_REJECTED_TITLE = "回答未被接受";

/** 卡片配色语义与飞书模板颜色的对应关系。 */
const TONE_TEMPLATE: Record<ReplyTone, string> = {
  info: "blue",
  success: "green",
  warning: "orange",
  error: "red",
};

/** 短字段两列并排，长字段占满整行。 */
const SHORT_VALUE_LIMIT = 24;

interface ContentCardField {
  is_short: boolean;
  text: { tag: "lark_md"; content: string };
}

interface ContentCardColumn {
  tag: "column";
  width: "weighted";
  weight: number;
  vertical_align: "top";
  elements: Array<{ tag: "div"; text: { tag: "lark_md"; content: string } }>;
}

interface ContentCardColumnSet {
  tag: "column_set";
  flex_mode: "none";
  horizontal_spacing: "default";
  columns: [ContentCardColumn, ContentCardColumn];
}

type ContentCardElement =
  | { tag: "div"; text: { tag: "lark_md"; content: string } }
  | { tag: "div"; fields: ContentCardField[] }
  | ContentCardColumnSet
  | { tag: "hr" }
  | { tag: "note"; elements: Array<{ tag: "plain_text"; content: string }> };

/** 对齐列表的列权重，左列留足命令与参数的宽度，右列取剩余空间。 */
const ENTRY_LABEL_WEIGHT = 3;
const ENTRY_VALUE_WEIGHT = 5;

export interface ContentCard {
  config: { wide_screen_mode: boolean; update_multi: boolean };
  header: { template: string; title: { tag: "plain_text"; content: string } };
  elements: ContentCardElement[];
}

/** Markdown 正文卡片：card 2.0 的 markdown 元素支持标题与列表。 */
export interface MarkdownCard {
  schema: "2.0";
  config: { wide_screen_mode: boolean };
  header: { template: string; title: { tag: "plain_text"; content: string } };
  body: { elements: Array<{ tag: "markdown"; content: string }> };
}

/** Markdown 元素的内容上限，超过后按行切开。 */
const MARKDOWN_ELEMENT_CHARS = 8000;

/** 把 Markdown 正文转成 card 2.0 卡片，正文按行切成多个元素。 */
export function buildMarkdownCard(block: CardBlock): MarkdownCard {
  const elements = splitMarkdown(block.markdown ?? "").map((content) => ({
    tag: "markdown" as const,
    content,
  }));

  return {
    schema: "2.0",
    config: { wide_screen_mode: true },
    header: {
      template: TONE_TEMPLATE[block.tone ?? "info"],
      title: { tag: "plain_text", content: block.title },
    },
    body: { elements },
  };
}

/** 按行切分，单行超过上限时再按字符切开。 */
function splitMarkdown(markdown: string): string[] {
  const chunks: string[] = [];
  let current = "";

  for (const line of markdown.split("\n")) {
    const candidate = current === "" ? line : `${current}\n${line}`;

    if (candidate.length <= MARKDOWN_ELEMENT_CHARS) {
      current = candidate;
      continue;
    }

    if (current !== "") {
      chunks.push(current);
    }

    let rest = line;

    while (rest.length > MARKDOWN_ELEMENT_CHARS) {
      chunks.push(rest.slice(0, MARKDOWN_ELEMENT_CHARS));
      rest = rest.slice(MARKDOWN_ELEMENT_CHARS);
    }

    current = rest;
  }

  if (current !== "") {
    chunks.push(current);
  }

  return chunks;
}

/** 把命令回复卡片转换为飞书卡片 JSON。 */
export function buildContentCard(block: CardBlock): ContentCard {
  const elements: ContentCardElement[] = [];

  if (block.fields !== undefined && block.fields.length > 0) {
    elements.push({
      tag: "div",
      fields: block.fields.map((field) => ({
        is_short: isShortField(field),
        text: { tag: "lark_md", content: `**${field.label}**\n${field.value}` },
      })),
    });
  }

  if (block.entries !== undefined) {
    const heading = block.entries.title === undefined ? "" : `**${block.entries.title}**\n`;

    if (heading !== "") {
      elements.push({ tag: "div", text: { tag: "lark_md", content: heading.trimEnd() } });
    }

    for (const row of block.entries.rows) {
      elements.push(entryRow(row.label, row.value));
    }
  }

  for (const section of block.sections ?? []) {
    const heading = section.title === undefined ? "" : `**${section.title}**\n`;

    elements.push({
      tag: "div",
      text: { tag: "lark_md", content: `${heading}${section.markdown}` },
    });
  }

  if (block.footer !== undefined) {
    elements.push({ tag: "hr" });
    elements.push({
      tag: "note",
      elements: [{ tag: "plain_text", content: block.footer }],
    });
  }

  return {
    config: { wide_screen_mode: true, update_multi: true },
    header: {
      template: TONE_TEMPLATE[block.tone ?? "info"],
      title: { tag: "plain_text", content: block.title },
    },
    elements,
  };
}

function isShortField(field: ReplyField): boolean {
  return !field.value.includes("\n") && field.value.length <= SHORT_VALUE_LIMIT;
}

/** 一行两列：左列加粗标签，右列说明，列宽按权重固定保持对齐。 */
function entryRow(label: string, value: string): ContentCardColumnSet {
  return {
    tag: "column_set",
    flex_mode: "none",
    horizontal_spacing: "default",
    columns: [
      {
        tag: "column",
        width: "weighted",
        weight: ENTRY_LABEL_WEIGHT,
        vertical_align: "top",
        elements: [{ tag: "div", text: { tag: "lark_md", content: `**${label}**` } }],
      },
      {
        tag: "column",
        width: "weighted",
        weight: ENTRY_VALUE_WEIGHT,
        vertical_align: "top",
        elements: [{ tag: "div", text: { tag: "lark_md", content: value } }],
      },
    ],
  };
}

/** 构造提问卡片。confirm 与单选带按钮，多选与文本只给说明。 */
export function buildInteractionCard(input: InteractionCardInput): InteractionCard {
  const elements: CardElement[] = [
    { tag: "div", text: { tag: "lark_md", content: bodyOf(input) } },
  ];
  const buttons = buttonsOf(input);

  if (buttons.length > 0) {
    elements.push({ tag: "action", actions: buttons });
  }

  if (input.expiresAt !== undefined) {
    elements.push({
      tag: "note",
      elements: [{ tag: "plain_text", content: `有效期至 ${input.expiresAt}` }],
    });
  }

  return {
    config: { update_multi: true },
    header: { title: { tag: "plain_text", content: CARD_TITLE } },
    elements,
  };
}

/** 回答处理完成后替换原卡片：成功显示摘要，拒绝显示原因。 */
export function buildInteractionResultCard(outcome: InteractionAnswerOutcome): InteractionCard {
  const answered = outcome.kind === "answered";

  return {
    config: { update_multi: true },
    header: {
      title: {
        tag: "plain_text",
        content: answered ? CARD_ANSWERED_TITLE : CARD_REJECTED_TITLE,
      },
    },
    elements: [
      {
        tag: "div",
        text: {
          tag: "lark_md",
          content: answered ? outcome.summary : outcome.reason,
        },
      },
    ],
  };
}

/**
 * 卡片回调响应体。新版卡片回调要求把新卡片包在
 * `card.type = raw` 里，直接返回卡片不会生效。
 */
export function cardCallbackResponse(card: InteractionCard): object {
  return { card: { type: "raw", data: card } };
}

/** 严格解析按钮 `value`，非本应用写入的结构返回 undefined。 */
export function parseCardActionValue(value: unknown): CardActionValue | undefined {
  if (typeof value !== "object" || value === null) {
    return undefined;
  }

  const record = value as Record<string, unknown>;
  const requestId = record.piImRequestId;

  if (typeof requestId !== "string" || requestId === "") {
    return undefined;
  }

  try {
    return {
      piImRequestId: requestId,
      piImResponse: parseInteractionResponse(record.piImResponse),
    };
  } catch {
    return undefined;
  }
}

function bodyOf(input: InteractionCardInput): string {
  const lines = [input.prompt];

  // 单选用按钮呈现选项，正文不再重复列出；多选没有按钮，必须列出。
  if (input.input.kind === "select" && input.input.multiple === true) {
    for (const [index, option] of input.input.options.entries()) {
      const description = option.description === undefined ? "" : ` — ${option.description}`;
      lines.push(`${index + 1}. ${option.label}${description}`);
    }
    lines.push("请回复选项序号或 ID，多个用逗号分隔。");
  }

  if (input.input.kind === "text") {
    const hint = input.input.placeholder === undefined ? "" : `（${input.input.placeholder}）`;
    const limit = input.input.maxLength === undefined ? "" : `，最多 ${input.input.maxLength} 字`;
    lines.push(`请直接回复文字内容${hint}${limit}。`);
  }

  return lines.join("\n");
}

function buttonsOf(input: InteractionCardInput): CardActionButton[] {
  switch (input.input.kind) {
    case "confirm":
      return [
        button(
          "primary",
          input.input.approveLabel ?? "是",
          {
            kind: "confirm",
            approved: true,
          },
          input.requestId,
        ),
        button(
          "danger",
          input.input.rejectLabel ?? "否",
          {
            kind: "confirm",
            approved: false,
          },
          input.requestId,
        ),
      ];
    case "select":
      if (input.input.multiple === true) {
        return [];
      }

      return input.input.options.map((option) =>
        button(
          "default",
          option.label,
          { kind: "select", optionIds: [option.id] },
          input.requestId,
        ),
      );
    case "text":
      return [];
  }
}

function button(
  type: "primary" | "default" | "danger",
  label: string,
  response: InteractionResponse,
  requestId: string,
): CardActionButton {
  return {
    tag: "button",
    text: { tag: "plain_text", content: label },
    type,
    value: { piImRequestId: requestId, piImResponse: response },
  };
}

/** 出站交互块转换为卡片输入。 */
export function cardInputOf(block: InteractionBlock): InteractionCardInput {
  return {
    requestId: block.requestId,
    prompt: block.prompt,
    input: block.input,
    ...(block.expiresAt === undefined ? {} : { expiresAt: block.expiresAt }),
  };
}

/** 回答本身的展示文本，回答摘要与卡片共用。 */
export function summaryOf(input: InteractionInput, response: InteractionResponse): string {
  switch (response.kind) {
    case "confirm":
      return response.approved ? "已记录：是" : "已记录：否";
    case "select": {
      const labels = response.optionIds.map((id) => {
        if (input.kind !== "select") {
          return id;
        }

        return input.options.find((option) => option.id === id)?.label ?? id;
      });

      return labels.length === 0 ? "已记录选择" : `已选择：${labels.join("、")}`;
    }
    case "text":
      return `已记录：${response.text}`;
    case "cancelled":
      return "提问已取消";
  }
}
