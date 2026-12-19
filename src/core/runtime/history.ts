import { access } from "node:fs/promises";
import { type SessionContext, SessionManager } from "@earendil-works/pi-coding-agent";
import type { SessionMessage } from "../contracts/tools.ts";

/** 上下文消息列表类型，来自 Pi 的会话上下文构建结果。 */
type ContextMessage = SessionContext["messages"][number];

/** 历史消息的角色。工具结果只保留工具名。 */
export type HistoryRole = "user" | "assistant" | "tool";

/** 一条历史消息的摘要，内容不截断，由命令层负责展示格式。 */
export interface HistoryEntry {
  role: HistoryRole;
  content: string;
  /** 消息时间戳，毫秒。 */
  timestamp: number;
}

/**
 * 从会话上下文的消息列表里取最近 `limit` 条消息摘要。
 * 非消息条目（思考等级、模型变更、压缩摘要）不会出现在上下文消息中，
 * 因此天然被跳过；无法识别的角色也直接略过。
 */
export function readSessionHistory(
  messages: readonly ContextMessage[],
  limit: number,
): HistoryEntry[] {
  const entries: HistoryEntry[] = [];

  for (const message of messages) {
    const entry = toHistoryEntry(message);

    if (entry !== undefined) {
      entries.push(entry);
    }
  }

  return limit <= 0 ? [] : entries.slice(-limit);
}

/**
 * 读取会话文件当前分支中的用户与助手纯文本消息。
 * 跳过工具结果、思考、压缩摘要与分支摘要等条目。
 */
export async function readSessionMessages(sessionFile: string): Promise<SessionMessage[]> {
  // SessionManager.open 遇到不存在的路径会新建内存会话，先确认文件可读。
  await access(sessionFile);

  const manager = SessionManager.open(sessionFile);
  const messages: SessionMessage[] = [];

  for (const entry of manager.getBranch()) {
    if (entry.type !== "message") {
      continue;
    }

    const message = entry.message;

    if (message.role !== "user" && message.role !== "assistant") {
      continue;
    }

    const text = textOfMessageContent(message.content);

    if (text === "") {
      continue;
    }

    messages.push({ role: message.role, text, timestamp: message.timestamp });
  }

  return messages;
}

function textOfMessageContent(content: unknown): string {
  if (typeof content === "string") {
    return content;
  }

  if (!Array.isArray(content)) {
    return "";
  }

  return content
    .filter((block) => isTextBlock(block))
    .map((block) => textOfBlock(block))
    .join("\n");
}

function toHistoryEntry(message: ContextMessage): HistoryEntry | undefined {
  switch (message.role) {
    case "user":
      return {
        role: "user",
        content: textOfUserContent(message.content),
        timestamp: message.timestamp,
      };
    case "assistant": {
      const content = textOfAssistantContent(message.content);

      return content === ""
        ? undefined
        : { role: "assistant", content, timestamp: message.timestamp };
    }
    case "toolResult":
      // 工具结果只显示工具名，不输出参数与结果内容。
      return { role: "tool", content: message.toolName, timestamp: message.timestamp };
    default:
      return undefined;
  }
}

function textOfUserContent(content: unknown): string {
  if (typeof content === "string") {
    return content;
  }

  if (!Array.isArray(content)) {
    return "";
  }

  return content
    .filter((block) => isTextBlock(block))
    .map((block) => textOfBlock(block))
    .join("\n");
}

function textOfAssistantContent(content: unknown): string {
  if (!Array.isArray(content)) {
    return "";
  }

  const parts = content.filter((block) => isTextBlock(block)).map((block) => textOfBlock(block));

  return parts.join("\n");
}

function isTextBlock(block: unknown): boolean {
  return typeof block === "object" && block !== null && "type" in block && block.type === "text";
}

function textOfBlock(block: unknown): string {
  if (typeof block === "object" && block !== null && "text" in block) {
    const text = (block as { text?: unknown }).text;

    return typeof text === "string" ? text : "";
  }

  return "";
}
