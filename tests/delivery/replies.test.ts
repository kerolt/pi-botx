import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ChannelAdapter, ChannelCapabilities } from "../../src/core/contracts/channel.ts";
import type { DeliveryReceipt } from "../../src/core/contracts/delivery.ts";
import type { OutboundMessage } from "../../src/core/contracts/message.ts";
import type { StructuredReply } from "../../src/core/contracts/reply.ts";
import { deliveryTargetKey } from "../../src/core/contracts/target.ts";
import { renderTextBlock } from "../../src/core/delivery/reply-render.ts";
import { DeliveryService } from "../../src/core/delivery/service.ts";
import { StateStore } from "../../src/core/state/store.ts";
import { inbound } from "../gateway/fixtures.ts";

const NOW = "2026-12-03T08:30:00.000Z";

const capabilities: ChannelCapabilities = {
  channel: "feishu",
  threads: true,
  streaming: true,
  markdown: true,
  cards: true,
  media: { image: true, file: true },
  interactions: ["confirm", "select", "text"],
};

const reply: StructuredReply = {
  title: "运行状态",
  tone: "info",
  fields: [
    { label: "Bot", value: "support-bot" },
    { label: "状态", value: "空闲" },
  ],
  footer: "发送 /help 查看全部命令",
};

interface Recorded {
  sent: OutboundMessage[];
  streamCalls: () => number;
}

function fakeAdapter(options: { cards?: boolean; markdown?: boolean } = {}): {
  adapter: ChannelAdapter;
  recorded: Recorded;
} {
  const sent: OutboundMessage[] = [];
  let streams = 0;

  const adapter: ChannelAdapter = {
    capabilities: {
      ...capabilities,
      cards: options.cards ?? true,
      markdown: options.markdown ?? true,
    },
    start: async () => {},
    stop: async () => {},
    status: () => ({ state: "connected", updatedAt: NOW }),
    send: async (message) => {
      sent.push(message);

      return delivered(message, `om_${sent.length}`);
    },
    stream: async (target, producer) => {
      streams += 1;
      await producer({
        messageId: "om_stream",
        append: async () => {},
        setContent: async () => {},
      });

      return delivered(
        {
          target,
          blocks: [],
        },
        "om_stream",
      );
    },
  };

  return { adapter, recorded: { sent, streamCalls: () => streams } };
}

function delivered(message: OutboundMessage, platformMessageId: string): DeliveryReceipt {
  return {
    id: `rcpt_${platformMessageId}`,
    target: message.target,
    status: "delivered",
    platformMessageId,
    createdAt: NOW,
  };
}

let root: string;
let state: StateStore;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "pi-im-replies-"));
  state = StateStore.open({ path: join(root, "state.db") });
});

afterEach(async () => {
  state.close();
  await rm(root, { recursive: true, force: true });
});

function seedCommandTurn(): { turnId: string; targetKey: string } {
  const message = inbound({
    eventId: "evt_reply",
    messageId: "om_in",
    trigger: { kind: "command", command: "/status" },
    blocks: [{ kind: "text", text: "/status" }],
  });
  const targetKey = deliveryTargetKey(message.target);

  state.transaction(() => {
    state.inboundEvents.insert({
      botId: message.target.botId,
      eventId: message.eventId,
      targetKey,
      receivedAt: message.receivedAt,
    });
    state.turns.enqueue({
      id: "turn_reply",
      botId: message.target.botId,
      eventId: message.eventId,
      targetKey,
      createdAt: message.receivedAt,
      payloadJson: JSON.stringify(message),
    });
  });

  return { turnId: "turn_reply", targetKey };
}

describe("结构化回复投递", () => {
  it("命令回合不创建流，直接发送卡片并写回执", async () => {
    const { turnId, targetKey } = seedCommandTurn();
    const { adapter, recorded } = fakeAdapter();
    const delivery = new DeliveryService({ state, adapterFor: () => adapter });

    await delivery.handle({ type: "turn_started", turnId, targetKey, botId: "support-bot" });
    expect(recorded.streamCalls()).toBe(0);

    await delivery.handle({
      type: "turn_reply",
      turnId,
      targetKey,
      botId: "support-bot",
      reply,
    });
    await delivery.handle({ type: "turn_finished", turnId, targetKey, state: "succeeded" });

    expect(recorded.sent).toHaveLength(1);
    expect(recorded.sent[0]?.blocks).toEqual([{ kind: "card", ...reply }]);
    expect(recorded.sent[0]?.replyToMessageId).toBe("om_in");
    expect(state.deliveryReceipts.listByTurn(turnId)).toHaveLength(1);
  });

  it("回合失败时回复改为错误配色并附上原因", async () => {
    const { turnId, targetKey } = seedCommandTurn();
    const { adapter, recorded } = fakeAdapter();
    const delivery = new DeliveryService({ state, adapterFor: () => adapter });

    await delivery.handle({ type: "turn_started", turnId, targetKey, botId: "support-bot" });
    await delivery.handle({
      type: "turn_reply",
      turnId,
      targetKey,
      botId: "support-bot",
      reply,
    });
    await delivery.handle({
      type: "turn_finished",
      turnId,
      targetKey,
      state: "failed",
      error: "会话文件损坏",
    });

    const block = recorded.sent[0]?.blocks[0];
    expect(block).toMatchObject({
      kind: "card",
      tone: "error",
      footer: "会话文件损坏",
    });
  });

  it("渠道不支持卡片时发送 Markdown 文本", async () => {
    const { turnId, targetKey } = seedCommandTurn();
    const { adapter, recorded } = fakeAdapter({ cards: false });
    const delivery = new DeliveryService({ state, adapterFor: () => adapter });

    await delivery.handle({ type: "turn_started", turnId, targetKey, botId: "support-bot" });
    await delivery.handle({
      type: "turn_reply",
      turnId,
      targetKey,
      botId: "support-bot",
      reply,
    });
    await delivery.handle({ type: "turn_finished", turnId, targetKey, state: "succeeded" });

    expect(recorded.sent[0]?.blocks).toEqual([renderTextBlock(reply, true)]);
  });

  it("渠道不支持卡片与 markdown 时发送纯文本", async () => {
    const { turnId, targetKey } = seedCommandTurn();
    const { adapter, recorded } = fakeAdapter({ cards: false, markdown: false });
    const delivery = new DeliveryService({ state, adapterFor: () => adapter });

    await delivery.handle({ type: "turn_started", turnId, targetKey, botId: "support-bot" });
    await delivery.handle({
      type: "turn_reply",
      turnId,
      targetKey,
      botId: "support-bot",
      reply,
    });
    await delivery.handle({ type: "turn_finished", turnId, targetKey, state: "succeeded" });

    expect(recorded.sent[0]?.blocks).toEqual([renderTextBlock(reply, false)]);
  });

  it("立即执行命令的结构化提示直接发送", async () => {
    const { targetKey } = seedCommandTurn();
    const { adapter, recorded } = fakeAdapter();
    const delivery = new DeliveryService({ state, adapterFor: () => adapter });
    const message = inbound({ eventId: "evt_notice", messageId: "om_notice" });

    await delivery.handle({
      type: "notice",
      botId: "support-bot",
      targetKey,
      target: message.target,
      content: { kind: "reply", reply },
      replyToMessageId: "om_notice",
    });

    expect(recorded.streamCalls()).toBe(0);
    expect(recorded.sent[0]?.blocks).toEqual([{ kind: "card", ...reply }]);
    expect(recorded.sent[0]?.replyToMessageId).toBe("om_notice");
  });

  it("纯文本提示沿用文本发送路径", async () => {
    const { targetKey } = seedCommandTurn();
    const { adapter, recorded } = fakeAdapter();
    const delivery = new DeliveryService({ state, adapterFor: () => adapter });
    const message = inbound({ eventId: "evt_text_notice", messageId: "om_notice" });

    await delivery.handle({
      type: "notice",
      botId: "support-bot",
      targetKey,
      target: message.target,
      content: { kind: "text", text: "这是一条提示" },
      replyToMessageId: "om_notice",
    });

    expect(recorded.streamCalls()).toBe(1);
    expect(recorded.sent).toHaveLength(0);
  });
});
