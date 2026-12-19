import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import type { Bot } from "../domain/bot.ts";
import type { SessionBinding } from "../state/types.ts";

/** 会话分支中的一条纯文本消息，用于渠道工具检索。 */
export interface SessionMessage {
  readonly role: "user" | "assistant";
  readonly text: string;
  readonly timestamp: number;
}

/** 渠道工具运行上下文，由网关构造并提供状态读取能力。 */
export interface ChannelToolContext {
  readonly bot: Bot;
  readonly targetKey: string;
  readonly chatKey: string;
  listChatBindings(): SessionBinding[];
  readSessionMessages(sessionFile: string): Promise<SessionMessage[]>;
}

/** 单个渠道提供的工具集合。 */
export interface ChannelToolkit {
  createTools(context: ChannelToolContext): ToolDefinition[];
}

export type ChannelToolkitFactory = () => ChannelToolkit;
