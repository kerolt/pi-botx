import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { StateStore } from "../../src/core/state/store.ts";
import { inboundEvent } from "./fixtures.ts";
import { createTempDatabase, removeTempDatabase, type TempDatabase } from "./temp.ts";

let temp: TempDatabase;
let store: StateStore;

beforeEach(async () => {
  temp = await createTempDatabase();
  store = StateStore.open({ path: temp.path });
});

afterEach(async () => {
  store.close();
  await removeTempDatabase(temp);
});

describe("InboundEventRepository", () => {
  it("首次插入返回 true，重复事件返回 false", () => {
    const event = inboundEvent();

    expect(store.inboundEvents.insert(event)).toBe(true);
    expect(store.inboundEvents.insert(event)).toBe(false);
  });

  it("同一事件在不同 Bot 上分别去重", () => {
    expect(store.inboundEvents.insert(inboundEvent({ botId: "support-bot" }))).toBe(true);
    expect(store.inboundEvents.insert(inboundEvent({ botId: "review-bot" }))).toBe(true);
    expect(store.inboundEvents.insert(inboundEvent({ botId: "review-bot" }))).toBe(false);
  });

  it("可以查询已接受的事件", () => {
    store.inboundEvents.insert(inboundEvent());

    expect(store.inboundEvents.has("support-bot", "evt_01")).toBe(true);
    expect(store.inboundEvents.has("support-bot", "evt_unknown")).toBe(false);
    expect(store.inboundEvents.has("other-bot", "evt_01")).toBe(false);
  });

  it("去重记录在重新打开后仍然有效", () => {
    store.inboundEvents.insert(inboundEvent());
    store.close();

    store = StateStore.open({ path: temp.path });

    expect(store.inboundEvents.insert(inboundEvent())).toBe(false);
  });
});
