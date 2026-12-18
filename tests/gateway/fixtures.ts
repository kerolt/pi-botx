import type { InboundMessage, InboundTrigger } from "../../src/core/contracts/message.ts";
import { GROUP_ID, SUPPORT_BOT_ID, USER_ID } from "./harness.ts";

export interface InboundOptions {
  eventId?: string;
  messageId?: string;
  botId?: string;
  chatId?: string;
  chatType?: "direct" | "group" | "topic";
  senderId?: string;
  isBot?: boolean;
  trigger?: InboundTrigger;
  blocks?: InboundMessage["blocks"];
  receivedAt?: string;
  threadId?: string;
}

export function inbound(options: InboundOptions = {}): InboundMessage {
  const chatType = options.chatType ?? "direct";
  const chatId = options.chatId ?? (chatType === "direct" ? "oc_direct" : GROUP_ID);
  const trigger: InboundTrigger =
    options.trigger ?? (chatType === "direct" ? { kind: "direct" } : { kind: "mention" });

  return {
    eventId: options.eventId ?? "evt_1",
    ...(options.messageId === undefined ? {} : { messageId: options.messageId }),
    target: {
      botId: options.botId ?? SUPPORT_BOT_ID,
      channel: "feishu",
      tenantOrDomain: "tenant-100",
      chatId,
      ...(options.threadId === undefined ? {} : { threadId: options.threadId }),
    },
    conversation: {
      type: chatType === "direct" ? "direct" : options.threadId === undefined ? chatType : "topic",
    },
    sender: { id: options.senderId ?? USER_ID, isBot: options.isBot ?? false },
    blocks: options.blocks ?? [{ kind: "text", text: "你好" }],
    mentions: [],
    trigger,
    receivedAt: options.receivedAt ?? "2026-12-03T08:30:00.000Z",
  };
}
