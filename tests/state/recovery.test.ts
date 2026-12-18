import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { StateStore } from "../../src/core/state/store.ts";
import { inboundEvent, targetKey, turnInput } from "./fixtures.ts";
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

describe("启动恢复", () => {
  it("保留排队任务并把运行中任务标记为 unknown", () => {
    store.inboundEvents.insert(inboundEvent({ eventId: "evt_01" }));
    store.inboundEvents.insert(inboundEvent({ eventId: "evt_02" }));
    store.turns.enqueue(
      turnInput({ id: "turn_running", eventId: "evt_01", createdAt: "2026-12-03T08:30:01.000Z" }),
    );
    store.turns.enqueue(
      turnInput({ id: "turn_queued", eventId: "evt_02", createdAt: "2026-12-03T08:30:02.000Z" }),
    );
    store.turns.claimNext(targetKey);

    const report = store.recoverAfterRestart();

    expect(report).toEqual({ markedUnknown: 1, queuedTurns: 1, cancelledInteractions: 0 });

    const interrupted = store.turns.find("turn_running");
    expect(interrupted?.state).toBe("unknown");
    expect(interrupted?.error).toBe("进程重启时 Turn 正在执行，结果未知");
    expect(interrupted?.finishedAt).toBeDefined();

    expect(store.turns.find("turn_queued")?.state).toBe("queued");
  });

  it("重复恢复不会重复标记", () => {
    store.inboundEvents.insert(inboundEvent());
    store.turns.enqueue(turnInput());
    store.turns.claimNext(targetKey);

    expect(store.recoverAfterRestart()).toEqual({
      markedUnknown: 1,
      queuedTurns: 0,
      cancelledInteractions: 0,
    });
    expect(store.recoverAfterRestart()).toEqual({
      markedUnknown: 0,
      queuedTurns: 0,
      cancelledInteractions: 0,
    });
  });

  it("恢复不影响已结束的任务", () => {
    store.inboundEvents.insert(inboundEvent());
    store.turns.enqueue(turnInput());
    store.turns.claimNext(targetKey);
    store.turns.updateState("turn_01", "succeeded");

    expect(store.recoverAfterRestart()).toEqual({
      markedUnknown: 0,
      queuedTurns: 0,
      cancelledInteractions: 0,
    });
    expect(store.turns.find("turn_01")?.state).toBe("succeeded");
  });

  it("恢复后 unknown 任务阻塞排队任务，显式处理后继续", () => {
    store.inboundEvents.insert(inboundEvent({ eventId: "evt_01" }));
    store.inboundEvents.insert(inboundEvent({ eventId: "evt_02" }));
    store.turns.enqueue(
      turnInput({ id: "turn_running", eventId: "evt_01", createdAt: "2026-12-03T08:30:01.000Z" }),
    );
    store.turns.enqueue(
      turnInput({ id: "turn_queued", eventId: "evt_02", createdAt: "2026-12-03T08:30:02.000Z" }),
    );
    store.turns.claimNext(targetKey);

    store.recoverAfterRestart();

    expect(store.turns.claimNext(targetKey)).toBeUndefined();

    store.turns.resolveUnknown("turn_running", "discard");

    const claimed = store.turns.claimNext(targetKey);
    expect(claimed?.id).toBe("turn_queued");
    expect(claimed?.state).toBe("running");
  });

  it("恢复后的 unknown 任务需要显式处理", () => {
    store.inboundEvents.insert(inboundEvent());
    store.turns.enqueue(turnInput());
    store.turns.claimNext(targetKey);
    store.recoverAfterRestart();

    expect(store.turns.listByState("unknown").map((turn) => turn.id)).toEqual(["turn_01"]);
    expect(store.turns.countByState("running")).toBe(0);
  });
});
