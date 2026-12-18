import type { ChannelCapabilities } from "../src/core/contracts/channel.ts";
import type { InboundMessage, OutboundMessage } from "../src/core/contracts/message.ts";
import type { DeliveryTarget } from "../src/core/contracts/target.ts";
import type { Bot } from "../src/core/domain/bot.ts";
import type { PersonaPreset } from "../src/core/domain/persona.ts";

export const target: DeliveryTarget = {
  botId: "support-bot",
  channel: "feishu",
  tenantOrDomain: "tenant-100",
  chatId: "oc_5f2a91",
  threadId: "omt_9c1d",
};

export const bot: Bot = {
  id: "support-bot",
  name: "支持机器人",
  channel: "feishu",
  credentialRef: "feishu-support",
  personaId: "support-engineer",
  model: { provider: "anthropic", id: "claude-sonnet-4-5" },
  workspace: "/home/kerolt/projects/pi/pi-im",
  access: {
    admins: ["ou_9f3c"],
    directUsers: ["ou_9f3c"],
    groups: ["oc_5f2a91"],
    commands: { allow: ["/preset", "/persona", "/status"] },
    groupTrigger: { requireMention: true, respondToBots: false },
  },
  busyStrategy: "queue",
  enabled: true,
};

export const persona: PersonaPreset = {
  id: "support-engineer",
  name: "支持工程师",
  description: "回答构建与部署问题",
  systemPrompt: "你是负责构建问题的支持工程师。",
  skills: ["pnpm"],
};

export const capabilities: ChannelCapabilities = {
  channel: "feishu",
  threads: true,
  streaming: true,
  markdown: true,
  cards: true,
  media: { image: true, file: true },
  interactions: ["confirm", "select", "text"],
  maxTextLength: 8000,
};

export const inboundMessage: InboundMessage = {
  eventId: "evt_01HZX9",
  target,
  conversation: { type: "topic", title: "构建失败排查" },
  sender: { id: "ou_9f3c", name: "张三", isBot: false },
  blocks: [{ kind: "text", text: "帮我看下构建失败的原因" }],
  mentions: [{ id: "cli_a1b2c3", name: "pi-im", isBot: true }],
  trigger: { kind: "mention" },
  receivedAt: "2026-12-03T08:30:00Z",
  replyToMessageId: "om_1234",
};

export const outboundMessage: OutboundMessage = {
  target,
  blocks: [
    { kind: "text", text: "**构建失败**来自类型检查", format: "markdown" },
    {
      kind: "interaction",
      requestId: "req_7d1",
      prompt: "是否重新执行构建？",
      input: { kind: "confirm" },
    },
  ],
};
