import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ChannelAdapter, ChannelCapabilities } from "../../src/core/contracts/channel.ts";
import type { DeliveryReceipt } from "../../src/core/contracts/delivery.ts";
import type { OutboundMessage } from "../../src/core/contracts/message.ts";
import { deliveryTargetKey } from "../../src/core/contracts/target.ts";
import { DeliveryService } from "../../src/core/delivery/service.ts";
import { StateStore } from "../../src/core/state/store.ts";
import { inbound } from "../gateway/fixtures.ts";

const NOW = "2026-12-03T08:30:00.000Z";

const capabilities: ChannelCapabilities = {
  channel: "feishu",
  threads: true,
  streaming: false,
  markdown: true,
  cards: true,
  media: { image: true, file: true },
  interactions: ["confirm", "select", "text"],
};

interface Recorded {
  steps: string[];
  reactions: Array<{ messageId: string; emoji: string }>;
  removed: Array<{ messageId: string; reactionId: string }>;
}

function fakeAdapter(options: { reactions?: boolean } = {}): {
  adapter: ChannelAdapter;
  recorded: Recorded;
} {
  const recorded: Recorded = { steps: [], reactions: [], removed: [] };
  const withReactions = options.reactions ?? true;

  const adapter: ChannelAdapter = {
    capabilities,
    start: async () => {},
    stop: async () => {},
    status: () => ({ state: "connected", updatedAt: NOW }),
    send: async (message) => {
      recorded.steps.push("send");

      return delivered(message, "om_reply");
    },
    ...(withReactions
      ? {
          addReaction: async (messageId: string, emoji: string) => {
            recorded.steps.push("add-reaction");
            recorded.reactions.push({ messageId, emoji });

            return "reaction_1";
          },
          removeReaction: async (messageId: string, reactionId: string) => {
            recorded.steps.push("remove-reaction");
            recorded.removed.push({ messageId, reactionId });
          },
        }
      : {}),
  };

  return { adapter, recorded };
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
  root = await mkdtemp(join(tmpdir(), "pi-im-reaction-"));
  state = StateStore.open({ path: join(root, "state.db") });
});

afterEach(async () => {
  state.close();
  await rm(root, { recursive: true, force: true });
});

function seedTurn(messageId: string): { turnId: string; targetKey: string } {
  const message = inbound({
    eventId: `evt_${messageId}`,
    messageId,
    blocks: [{ kind: "text", text: "解释一下幂等" }],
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
      id: `turn_${messageId}`,
      botId: message.target.botId,
      eventId: message.eventId,
      targetKey,
      createdAt: message.receivedAt,
      payloadJson: JSON.stringify(message),
    });
  });

  return { turnId: `turn_${messageId}`, targetKey };
}

describe("处理中表情", () => {
  it("回合开始时添加，投递完成后撤销", async () => {
    const { turnId, targetKey } = seedTurn("om_react_ok");
    const { adapter, recorded } = fakeAdapter();
    const delivery = new DeliveryService({ state, adapterFor: () => adapter });

    await delivery.handle({ type: "turn_started", turnId, targetKey, botId: "support-bot" });
    await delivery.handle({
      type: "turn_event",
      turnId,
      targetKey,
      event: { type: "text_delta", delta: "幂等是指同一请求重复提交只生效一次。" },
    });
    await delivery.handle({ type: "turn_finished", turnId, targetKey, state: "succeeded" });

    expect(recorded.reactions).toEqual([{ messageId: "om_react_ok", emoji: "OnIt" }]);
    expect(recorded.removed).toEqual([{ messageId: "om_react_ok", reactionId: "reaction_1" }]);
    expect(recorded.steps).toEqual(["add-reaction", "send", "remove-reaction"]);
  });

  it("关闭流式时回答作为独立消息在结尾发送", async () => {
    const { turnId, targetKey } = seedTurn("om_react_plain");
    const { adapter, recorded } = fakeAdapter();
    const delivery = new DeliveryService({ state, adapterFor: () => adapter });

    await delivery.handle({ type: "turn_started", turnId, targetKey, botId: "support-bot" });
    await delivery.handle({
      type: "turn_event",
      turnId,
      targetKey,
      event: { type: "text_delta", delta: "整段回答" },
    });
    await delivery.handle({ type: "turn_finished", turnId, targetKey, state: "succeeded" });

    expect(recorded.steps).toEqual(["add-reaction", "send", "remove-reaction"]);
  });

  it("失败回合也撤销表情", async () => {
    const { turnId, targetKey } = seedTurn("om_react_failed");
    const { adapter, recorded } = fakeAdapter();
    const delivery = new DeliveryService({ state, adapterFor: () => adapter });

    await delivery.handle({ type: "turn_started", turnId, targetKey, botId: "support-bot" });
    await delivery.handle({
      type: "turn_finished",
      turnId,
      targetKey,
      state: "failed",
      error: "上游调用失败",
    });

    expect(recorded.removed).toHaveLength(1);
  });

  it("渠道没有表情能力时不影响投递", async () => {
    const { turnId, targetKey } = seedTurn("om_react_none");
    const { adapter, recorded } = fakeAdapter({ reactions: false });
    const delivery = new DeliveryService({ state, adapterFor: () => adapter });

    await delivery.handle({ type: "turn_started", turnId, targetKey, botId: "support-bot" });
    await delivery.handle({
      type: "turn_event",
      turnId,
      targetKey,
      event: { type: "text_delta", delta: "回答" },
    });
    await delivery.handle({ type: "turn_finished", turnId, targetKey, state: "succeeded" });

    expect(recorded.steps).toEqual(["send"]);
    expect(state.deliveryReceipts.listByTurn(turnId)).toHaveLength(1);
  });
});
