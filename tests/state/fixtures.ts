import type {
  EnqueueTurnInput,
  InboundEventRecord,
  SessionBindingInput,
} from "../../src/core/state/types.ts";

export const targetKey = "support-bot\u0001feishu\u0001tenant-100\u0001oc_test\u0001omt_test";

export function bindingInput(overrides: Partial<SessionBindingInput> = {}): SessionBindingInput {
  return {
    targetKey,
    botId: "support-bot",
    channel: "feishu",
    tenantOrDomain: "tenant-100",
    chatId: "oc_test",
    threadId: "omt_test",
    sessionFile: "/tmp/pi-im/sessions/support-bot/session-1.jsonl",
    personaId: "support-engineer",
    personaSnapshot: "你是负责构建问题的支持工程师。",
    ...overrides,
  };
}

export function inboundEvent(overrides: Partial<InboundEventRecord> = {}): InboundEventRecord {
  return {
    botId: "support-bot",
    eventId: "evt_01",
    targetKey,
    receivedAt: "2026-12-03T08:30:00.000Z",
    ...overrides,
  };
}

export function turnInput(overrides: Partial<EnqueueTurnInput> = {}): EnqueueTurnInput {
  return {
    id: "turn_01",
    botId: "support-bot",
    eventId: "evt_01",
    targetKey,
    ...overrides,
  };
}
