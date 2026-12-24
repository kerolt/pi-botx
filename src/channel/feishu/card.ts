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

/** 卡片构造只关心交互块字段，请求与出站块共用同一结构。 */
export type InteractionCardInput = Pick<
  InteractionRequest,
  "requestId" | "prompt" | "input" | "expiresAt"
>;

/** 回调写入卡片的 `value`，确认类直接携带完整回答，表单类只携带请求 ID。 */
export interface CardActionValue {
  piImRequestId: string;
  piImResponse?: InteractionResponse;
}

interface CardText {
  tag: "plain_text";
  content: string;
}

interface CardCallbackBehavior {
  type: "callback";
  value: CardActionValue;
}

interface CardOption {
  text: CardText;
  value: string;
}

interface CardCallbackButton {
  tag: "button";
  name: string;
  text: CardText;
  type: "primary" | "default" | "danger";
  behaviors: CardCallbackBehavior[];
}

interface CardSubmitButton {
  tag: "button";
  name: string;
  text: CardText;
  type: "primary";
  form_action_type: "submit";
  behaviors: CardCallbackBehavior[];
}

type FormField =
  | {
      tag: "select_static";
      name: string;
      required: true;
      placeholder: CardText;
      options: CardOption[];
      width: "fill";
    }
  | {
      tag: "multi_select_static";
      name: string;
      required: true;
      placeholder: CardText;
      options: CardOption[];
      width: "fill";
    }
  | {
      tag: "input";
      name: string;
      required: true;
      placeholder: CardText;
      max_length: number;
      width: "fill";
      input_type?: "multiline_text";
      rows?: number;
      auto_resize?: boolean;
    };

type FormChild = FormField | CardSubmitButton;

type InteractionCardElement =
  | { tag: "markdown"; content: string; text_size?: "notation" }
  | { tag: "hr" }
  | { tag: "form"; name: string; elements: FormChild[] }
  | {
      tag: "column_set";
      flex_mode: "none";
      horizontal_spacing: "default";
      columns: Array<{
        tag: "column";
        width: "weighted";
        weight: number;
        elements: CardCallbackButton[];
      }>;
    };

export interface InteractionCard {
  schema: "2.0";
  config: { wide_screen_mode: boolean; update_multi: boolean };
  header: { template: string; title: CardText };
  body: { elements: InteractionCardElement[] };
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

/** 表单字段名，回调时作为 `form_value` 的键。 */
const FORM_OPTION_FIELD = "option";
const FORM_TEXT_FIELD = "text";
const FORM_NAME = "piInteractionForm";
const SUBMIT_BUTTON_NAME = "piInteractionSubmit";

/** 输入框组件允许的最大长度上限。 */
const INPUT_MAX_LENGTH = 1000;

/** 构造 card 2.0 提问卡片。confirm 用回调按钮，其余用表单组件加提交按钮。 */
export function buildInteractionCard(input: InteractionCardInput): InteractionCard {
  const elements: InteractionCardElement[] = [
    { tag: "markdown", content: input.prompt },
    ...interactionElementsOf(input),
  ];

  if (input.expiresAt !== undefined) {
    elements.push(expiryNote(input.expiresAt));
  }

  return {
    schema: "2.0",
    config: { wide_screen_mode: true, update_multi: true },
    header: {
      template: TONE_TEMPLATE.info,
      title: { tag: "plain_text", content: CARD_TITLE },
    },
    body: { elements },
  };
}

/** 回答处理完成后替换原卡片：保留提问正文，成功显示摘要，拒绝显示原因。 */
export function buildInteractionResultCard(outcome: InteractionAnswerOutcome): InteractionCard {
  const answered = outcome.kind === "answered";
  const prompt = outcome.prompt;
  const elements: InteractionCardElement[] = [];

  if (prompt !== undefined) {
    elements.push({ tag: "markdown", content: prompt }, { tag: "hr" });
  }

  elements.push({
    tag: "markdown",
    content: answered ? outcome.summary : outcome.reason,
  });

  return {
    schema: "2.0",
    config: { wide_screen_mode: true, update_multi: true },
    header: {
      template: answered ? TONE_TEMPLATE.success : TONE_TEMPLATE.warning,
      title: {
        tag: "plain_text",
        content: answered ? CARD_ANSWERED_TITLE : CARD_REJECTED_TITLE,
      },
    },
    body: { elements },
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

  if (record.piImResponse === undefined) {
    return { piImRequestId: requestId };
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

/** 从卡片 2.0 表单提交回调的原始事件中提取回答。 */
export function parseCardFormResponse(raw: unknown): InteractionResponse | undefined {
  const formValue = readFormValue(raw);

  if (formValue === undefined) {
    return undefined;
  }

  const candidate = formResponseOf(formValue);

  if (candidate === undefined) {
    return undefined;
  }

  try {
    return parseInteractionResponse(candidate);
  } catch {
    return undefined;
  }
}

function interactionElementsOf(input: InteractionCardInput): InteractionCardElement[] {
  switch (input.input.kind) {
    case "confirm":
      return [confirmButtons(input)];
    case "select": {
      const field = selectField(input.input.options, input.input.multiple === true);
      return [formOf(field, input.requestId)];
    }
    case "text":
      return [formOf(textField(input), input.requestId)];
  }
}

function confirmButtons(input: InteractionCardInput): InteractionCardElement {
  if (input.input.kind !== "confirm") {
    throw new Error("确认按钮只有 confirm 交互可以构造");
  }

  return {
    tag: "column_set",
    flex_mode: "none",
    horizontal_spacing: "default",
    columns: [
      confirmColumn("primary", input.input.approveLabel ?? "是", input.requestId, true),
      confirmColumn("danger", input.input.rejectLabel ?? "否", input.requestId, false),
    ],
  };
}

function confirmColumn(
  type: "primary" | "danger",
  label: string,
  requestId: string,
  approved: boolean,
): {
  tag: "column";
  width: "weighted";
  weight: number;
  elements: CardCallbackButton[];
} {
  return {
    tag: "column",
    width: "weighted",
    weight: 1,
    elements: [
      {
        tag: "button",
        name: approved ? "piInteractionApprove" : "piInteractionReject",
        text: { tag: "plain_text", content: label },
        type,
        behaviors: [
          {
            type: "callback",
            value: {
              piImRequestId: requestId,
              piImResponse: { kind: "confirm", approved },
            },
          },
        ],
      },
    ],
  };
}

function selectField(
  options: readonly { id: string; label: string }[],
  multiple: boolean,
): FormField {
  const cardOptions = options.map((option) => ({
    text: { tag: "plain_text" as const, content: option.label },
    value: option.id,
  }));
  const placeholder = { tag: "plain_text" as const, content: "请选择" };

  if (multiple) {
    return {
      tag: "multi_select_static",
      name: FORM_OPTION_FIELD,
      required: true,
      placeholder,
      options: cardOptions,
      width: "fill",
    };
  }

  return {
    tag: "select_static",
    name: FORM_OPTION_FIELD,
    required: true,
    placeholder,
    options: cardOptions,
    width: "fill",
  };
}

function textField(input: InteractionCardInput): FormField {
  if (input.input.kind !== "text") {
    throw new Error("文本字段只有 text 交互可以构造");
  }

  const multiline = input.input.multiline === true;
  const maxLength = Math.min(input.input.maxLength ?? INPUT_MAX_LENGTH, INPUT_MAX_LENGTH);

  return {
    tag: "input",
    name: FORM_TEXT_FIELD,
    required: true,
    placeholder: { tag: "plain_text", content: input.input.placeholder ?? "请输入" },
    max_length: maxLength,
    width: "fill",
    ...(multiline ? { input_type: "multiline_text", rows: 3, auto_resize: true } : {}),
  };
}

function formOf(field: FormField, requestId: string): InteractionCardElement {
  return {
    tag: "form",
    name: FORM_NAME,
    elements: [
      field,
      {
        tag: "button",
        name: SUBMIT_BUTTON_NAME,
        text: { tag: "plain_text", content: "提交" },
        type: "primary",
        form_action_type: "submit",
        behaviors: [{ type: "callback", value: { piImRequestId: requestId } }],
      },
    ],
  };
}

function expiryNote(expiresAt: string): InteractionCardElement {
  const millis = Date.parse(expiresAt);

  if (Number.isNaN(millis)) {
    throw new Error(`无效的有效期时间：${expiresAt}`);
  }

  const stamp = `<local_datetime millisecond='${millis}' format_type='date_num'></local_datetime> <local_datetime millisecond='${millis}' format_type='time'></local_datetime>`;

  return { tag: "markdown", content: `有效期至 ${stamp}`, text_size: "notation" };
}

function readFormValue(raw: unknown): Record<string, unknown> | undefined {
  if (typeof raw !== "object" || raw === null) {
    return undefined;
  }

  const action = (raw as { action?: unknown }).action;

  if (typeof action !== "object" || action === null) {
    return undefined;
  }

  const formValue = (action as { form_value?: unknown }).form_value;

  if (typeof formValue !== "object" || formValue === null) {
    return undefined;
  }

  return formValue as Record<string, unknown>;
}

function formResponseOf(formValue: Record<string, unknown>): unknown {
  const option = formValue[FORM_OPTION_FIELD];

  if (option !== undefined) {
    return { kind: "select", optionIds: optionIdsOf(option) };
  }

  const text = formValue[FORM_TEXT_FIELD];

  if (typeof text === "string" && text.trim() !== "") {
    return { kind: "text", text };
  }

  return undefined;
}

function optionIdsOf(value: unknown): string[] {
  if (typeof value === "string") {
    return [value];
  }

  if (Array.isArray(value)) {
    return value.filter((item): item is string => typeof item === "string");
  }

  return [];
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
