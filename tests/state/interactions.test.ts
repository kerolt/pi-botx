import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { StateError } from "../../src/core/state/errors.ts";
import { StateStore } from "../../src/core/state/store.ts";
import { createTempDatabase, removeTempDatabase, type TempDatabase } from "./temp.ts";

const REQUEST_ID = "req_01";
const TARGET_KEY = "support-botfeishutenant-100oc_group";

let temp: TempDatabase;
let store: StateStore;

beforeEach(async () => {
  temp = await createTempDatabase();
  store = StateStore.open({ path: temp.path });
  store.interactions.create({
    requestId: REQUEST_ID,
    botId: "support-bot",
    targetKey: TARGET_KEY,
    turnId: "turn_01",
    requestJson: '{"kind":"interaction"}',
    createdAt: "2026-12-03T08:30:00.000Z",
  });
});

afterEach(async () => {
  store.close();
  await removeTempDatabase(temp);
});

describe("InteractionRepository", () => {
  it("创建后可查到等待中的请求", () => {
    const pending = store.interactions.findPending(TARGET_KEY);

    expect(pending).toMatchObject({
      requestId: REQUEST_ID,
      botId: "support-bot",
      turnId: "turn_01",
      state: "pending",
    });
    expect(store.interactions.listPending()).toHaveLength(1);
  });

  it("结算后不再是 pending，并记录回答", () => {
    const settled = store.interactions.settle(REQUEST_ID, "answered", '{"ok":true}');

    expect(settled.state).toBe("answered");
    expect(settled.answerJson).toBe('{"ok":true}');
    expect(settled.settledAt).toBeDefined();
    expect(store.interactions.findPending(TARGET_KEY)).toBeUndefined();
  });

  it("重复结算与未知请求直接报错", () => {
    store.interactions.settle(REQUEST_ID, "cancelled");

    expect(() => store.interactions.settle(REQUEST_ID, "expired")).toThrow(StateError);
    expect(() => store.interactions.settle("req_missing", "expired")).toThrow("交互请求不存在");
  });

  it("按目标键取消等待中的请求", () => {
    const cancelled = store.interactions.cancelPending(TARGET_KEY);

    expect(cancelled).toHaveLength(1);
    expect(cancelled[0]?.state).toBe("cancelled");
    expect(store.interactions.cancelPending(TARGET_KEY)).toHaveLength(0);
  });

  it("启动恢复把遗留的 pending 标记为 cancelled", () => {
    expect(store.interactions.recoverPending()).toBe(1);
    expect(store.interactions.find(REQUEST_ID)?.state).toBe("cancelled");
    expect(store.interactions.recoverPending()).toBe(0);
  });
});
