import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { deliveryTargetKey } from "../../src/core/contracts/target.ts";
import { StateError } from "../../src/core/state/errors.ts";
import { StateStore } from "../../src/core/state/store.ts";
import { inbound } from "../gateway/fixtures.ts";

let root: string;
let state: StateStore;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "pi-im-receipts-"));
  state = StateStore.open({ path: join(root, "state.db") });
});

afterEach(async () => {
  state.close();
  await rm(root, { recursive: true, force: true });
});

function seedTurn(): { turnId: string; targetKey: string } {
  const message = inbound({ eventId: "evt_receipt" });
  const targetKey = deliveryTargetKey(message.target);

  state.transaction(() => {
    state.inboundEvents.insert({
      botId: message.target.botId,
      eventId: message.eventId,
      targetKey,
      receivedAt: message.receivedAt,
    });
    state.turns.enqueue({
      id: "turn_receipt",
      botId: message.target.botId,
      eventId: message.eventId,
      targetKey,
      createdAt: message.receivedAt,
      payloadJson: JSON.stringify(message),
    });
  });

  return { turnId: "turn_receipt", targetKey };
}

function receiptInput(
  id: string,
  turnId: string,
  targetKey: string,
  status: "delivered" | "failed" | "unknown",
  createdAt: string,
) {
  return {
    id,
    turnId,
    targetKey,
    botId: "support-bot",
    channel: "feishu",
    status,
    ...(status === "delivered" ? { platformMessageId: `om_${id}` } : {}),
    ...(status === "failed" ? { error: "permission_denied 没有权限" } : {}),
    ...(status === "unknown" ? { platformMessageId: "om_unknown", error: "rate_limited" } : {}),
    createdAt,
  };
}

describe("DeliveryReceiptRepository", () => {
  it("保存并查询三种回执状态", () => {
    const { turnId, targetKey } = seedTurn();

    state.deliveryReceipts.insert(
      receiptInput("rcpt_failed", turnId, targetKey, "failed", "2026-12-03T08:30:00.000Z"),
    );
    state.deliveryReceipts.insert(
      receiptInput("rcpt_unknown", turnId, targetKey, "unknown", "2026-12-03T08:30:01.000Z"),
    );
    state.deliveryReceipts.insert(
      receiptInput("rcpt_delivered", turnId, targetKey, "delivered", "2026-12-03T08:30:02.000Z"),
    );

    const receipts = state.deliveryReceipts.listByTurn(turnId);

    expect(receipts.map((receipt) => receipt.status)).toEqual(["failed", "unknown", "delivered"]);
    expect(state.deliveryReceipts.require("rcpt_delivered")).toMatchObject({
      status: "delivered",
      platformMessageId: "om_rcpt_delivered",
      targetKey,
    });
    expect(state.deliveryReceipts.require("rcpt_unknown").platformMessageId).toBe("om_unknown");
  });

  it("缺失回执抛出 StateError", () => {
    expect(() => state.deliveryReceipts.require("missing")).toThrow(StateError);
    expect(() => state.deliveryReceipts.require("missing")).toThrow("投递回执不存在：missing");
  });
});
