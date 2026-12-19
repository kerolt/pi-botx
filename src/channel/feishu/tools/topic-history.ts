import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { type Static, Type } from "typebox";
import type { ChannelToolContext, SessionMessage } from "../../../core/contracts/index.ts";
import { chatKeyOfTargetKey } from "../../../core/contracts/target.ts";
import type { SessionBinding } from "../../../core/state/types.ts";

const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 30;
const MAX_MESSAGE_CHARS = 500;
const MAX_TOTAL_CHARS = 8000;

const TopicHistoryParams = Type.Object(
  {
    query: Type.Optional(Type.String({ maxLength: 256 })),
    limit: Type.Optional(Type.Integer({ minimum: 1, maximum: MAX_LIMIT })),
  },
  { additionalProperties: false },
);

type TopicHistoryInput = Static<typeof TopicHistoryParams>;

interface TopicGroup {
  binding: SessionBinding;
  messages: SessionMessage[];
  error: string | undefined;
}

/** 跨话题检索工具：读取同聊天其他话题的会话分支消息。 */
export function createTopicHistoryTool(
  context: ChannelToolContext,
): ToolDefinition<typeof TopicHistoryParams> {
  return {
    name: "topic_history",
    label: "跨话题检索",
    description: [
      "检索同一 Bot 同一群聊其他话题的会话消息，排除当前话题。",
      "query 为可选关键字，按大小写不敏感的包含匹配过滤用户与助手消息，省略时返回最近消息；",
      `limit 为返回消息总条数，取值 1 到 ${MAX_LIMIT}，默认 ${DEFAULT_LIMIT}；`,
      `每条消息截断到 ${MAX_MESSAGE_CHARS} 字符，总输出字符上限 ${MAX_TOTAL_CHARS}，达到上限后停止返回。`,
    ].join(""),
    parameters: TopicHistoryParams,
    promptSnippet: `topic_history：检索同群其他话题的会话消息，支持关键字过滤，最多 ${MAX_LIMIT} 条`,
    execute: async (_toolCallId, params) => {
      const text = await runTopicHistory(context, params);

      return { content: [{ type: "text", text }], details: undefined };
    },
  };
}

async function runTopicHistory(
  context: ChannelToolContext,
  params: TopicHistoryInput,
): Promise<string> {
  const keyword = params.query?.trim().toLowerCase() ?? "";
  const limit = params.limit ?? DEFAULT_LIMIT;
  const bindings = selectChatBindings(context);
  const groups: TopicGroup[] = [];

  for (const binding of bindings) {
    try {
      const messages = await context.readSessionMessages(binding.sessionFile);
      const ordered = [...messages].sort((a, b) => a.timestamp - b.timestamp);
      const matched =
        keyword === ""
          ? ordered
          : ordered.filter((message) => message.text.toLowerCase().includes(keyword));

      groups.push({ binding, messages: matched, error: undefined });
    } catch (error) {
      groups.push({ binding, messages: [], error: errorMessageOf(error) });
    }
  }

  return renderGroups(groups, limit);
}

/** 只在同 Bot、同渠道、同租户、同群或同私聊范围内选择其他话题的绑定。 */
function selectChatBindings(context: ChannelToolContext): SessionBinding[] {
  return context
    .listChatBindings()
    .filter((binding) => binding.targetKey !== context.targetKey)
    .filter(
      (binding) =>
        binding.botId === context.bot.id &&
        binding.channel === context.bot.channel &&
        chatKeyOfTargetKey(binding.targetKey) === context.chatKey,
    )
    .sort((a, b) => (a.targetKey < b.targetKey ? -1 : a.targetKey > b.targetKey ? 1 : 0));
}

function renderGroups(groups: readonly TopicGroup[], limit: number): string {
  const entries: Array<{ groupIndex: number; message: SessionMessage }> = [];

  groups.forEach((group, groupIndex) => {
    for (const message of group.messages) {
      entries.push({ groupIndex, message });
    }
  });

  entries.sort((a, b) => a.message.timestamp - b.message.timestamp);

  const selected = entries.slice(-limit);
  const selectedByGroup = new Map<number, SessionMessage[]>();

  for (const entry of selected) {
    const messages = selectedByGroup.get(entry.groupIndex) ?? [];
    messages.push(entry.message);
    selectedByGroup.set(entry.groupIndex, messages);
  }

  const visible = groups
    .map((group, groupIndex) => ({
      group,
      messages: selectedByGroup.get(groupIndex) ?? [],
    }))
    .filter(({ group, messages }) => messages.length > 0 || group.error !== undefined);

  if (visible.length === 0) {
    return "没有找到相关消息。";
  }

  const blocks: string[] = [];
  let totalChars = 0;
  let stopped = false;

  const append = (line: string): boolean => {
    const chunkLength = blocks.length === 0 ? line.length : line.length + 1;

    if (totalChars + chunkLength > MAX_TOTAL_CHARS) {
      stopped = true;
      return false;
    }

    blocks.push(line);
    totalChars += chunkLength;
    return true;
  };

  for (const { group, messages } of visible) {
    if (stopped) {
      break;
    }

    const label = group.binding.threadId ?? "主聊天";

    if (!append(`【话题：${label}】`)) {
      break;
    }

    if (group.error !== undefined) {
      if (!append(`读取失败：${group.error}`)) {
        break;
      }
      continue;
    }

    for (const message of messages) {
      const text = truncateText(message.text, MAX_MESSAGE_CHARS);
      const line = `[${formatTime(message.timestamp)}] ${roleLabel(message.role)}：${text}`;

      if (!append(line)) {
        break;
      }
    }
  }

  if (stopped) {
    blocks.push(`已达到总字符上限 ${MAX_TOTAL_CHARS}，停止返回后续消息。`);
  }

  return blocks.join("\n");
}

function roleLabel(role: SessionMessage["role"]): string {
  return role === "user" ? "用户" : "助手";
}

function truncateText(text: string, maxLength: number): string {
  return text.length > maxLength ? text.slice(0, maxLength) : text;
}

function formatTime(timestamp: number): string {
  const date = new Date(timestamp);
  const pad = (value: number): string => String(value).padStart(2, "0");

  return [
    `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`,
    `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`,
  ].join(" ");
}

function errorMessageOf(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);

  return message.replace(/\s+/g, " ");
}
