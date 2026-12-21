import type { CardBlock, TextBlock } from "../contracts/blocks.ts";
import type { ChannelCapabilities } from "../contracts/channel.ts";
import type { StructuredReply } from "../contracts/reply.ts";
import type { TurnTerminalState } from "../gateway/events.ts";

/** 把结构化回复展平为文本块；`markdown` 决定渠道的文本格式。 */
export function renderTextBlock(reply: StructuredReply, markdown: boolean): TextBlock {
  return {
    kind: "text",
    text: flattenReply(reply),
    format: markdown ? "markdown" : "plain",
  };
}

/** 把结构化回复转换为出站卡片块。 */
export function renderCardBlock(reply: StructuredReply): CardBlock {
  return { kind: "card", ...reply };
}

/** 按渠道能力选择同层的文本块或卡片块。 */
export function renderReplyBlock(
  reply: StructuredReply,
  capabilities: ChannelCapabilities,
): TextBlock | CardBlock {
  return capabilities.cards
    ? renderCardBlock(reply)
    : renderTextBlock(reply, capabilities.markdown);
}

/** 回合失败或取消时调整回复的配色与底部说明。 */
export function finalReplyOf(
  reply: StructuredReply,
  state: TurnTerminalState,
  error?: string,
): StructuredReply {
  if (state === "succeeded") {
    return reply;
  }

  return { ...reply, tone: "error", footer: composeFinalText("", state, error) };
}

export function composeFinalText(text: string, state: TurnTerminalState, error?: string): string {
  if (state === "succeeded") {
    return text;
  }

  // 错误原因已经是一句面向用户的提示时直接使用，不再叠加前缀。
  const reason = error === undefined || error.trim() === "" ? undefined : error;
  const notice = state === "cancelled" ? "已取消执行。" : (reason ?? "执行失败：未知错误");

  return text === "" ? notice : `${text}\n\n${notice}`;
}

/** 标题、字段、两列条目、段落与底部说明按固定顺序展平为多行文本。 */
function flattenReply(reply: StructuredReply): string {
  const lines = [reply.title];

  for (const field of reply.fields ?? []) {
    lines.push(`${field.label}：${field.value}`);
  }

  for (const entry of reply.entries?.rows ?? []) {
    lines.push(`${entry.label}  ${entry.value}`);
  }

  if (reply.markdown !== undefined) {
    lines.push(reply.markdown);
  }

  for (const section of reply.sections ?? []) {
    if (section.title !== undefined) {
      lines.push(`【${section.title}】`);
    }

    lines.push(section.markdown);
  }

  if (reply.footer !== undefined) {
    lines.push(reply.footer);
  }

  return lines.join("\n");
}
