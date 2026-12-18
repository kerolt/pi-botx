import type {
  CardBlock,
  CardEntries,
  CardField,
  CardSection,
  CardTone,
} from "../contracts/blocks.ts";

/** 构造卡片的输入，字段、对齐列表与段落都可省略。 */
export interface CardInput {
  title: string;
  tone?: CardTone;
  fields?: readonly CardField[];
  entries?: CardEntries;
  sections?: readonly CardSection[];
  footer?: string;
}

/** 命令回复卡片，未指定 tone 时使用普通信息配色。 */
export function commandCard(input: CardInput): CardBlock {
  const card: CardBlock = {
    kind: "card",
    title: input.title,
    tone: input.tone ?? "info",
  };

  if (input.fields !== undefined && input.fields.length > 0) {
    card.fields = [...input.fields];
  }

  if (input.entries !== undefined) {
    card.entries = { ...input.entries, rows: [...input.entries.rows] };
  }

  if (input.sections !== undefined && input.sections.length > 0) {
    card.sections = [...input.sections];
  }

  if (input.footer !== undefined) {
    card.footer = input.footer;
  }

  return card;
}

/** 操作成功的结果卡片。 */
export function successCard(input: CardInput): CardBlock {
  return commandCard({ ...input, tone: "success" });
}

/** 请求被拒绝或参数不合法的提示卡片。 */
export function warningCard(input: CardInput): CardBlock {
  return commandCard({ ...input, tone: "warning" });
}

/** 执行失败的提示卡片。 */
export function errorCard(input: CardInput): CardBlock {
  return commandCard({ ...input, tone: "error" });
}

/** 渠道不支持卡片时的纯文本表示。 */
export function cardToText(card: CardBlock): string {
  const lines = [card.title];

  for (const field of card.fields ?? []) {
    lines.push(`${field.label}：${field.value}`);
  }

  for (const entry of card.entries?.rows ?? []) {
    lines.push(`${entry.label}  ${entry.value}`);
  }

  for (const section of card.sections ?? []) {
    if (section.title !== undefined) {
      lines.push(`【${section.title}】`);
    }

    lines.push(section.markdown);
  }

  if (card.footer !== undefined) {
    lines.push(card.footer);
  }

  return lines.join("\n");
}
