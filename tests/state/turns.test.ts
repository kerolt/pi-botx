import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { StateStore } from "../../src/core/state/store.ts";
import type { TurnFinalState } from "../../src/core/state/types.ts";
import { inboundEvent, targetKey, turnInput } from "./fixtures.ts";
import { createTempDatabase, removeTempDatabase, type TempDatabase } from "./temp.ts";

let temp: TempDatabase;
let store: StateStore;

beforeEach(async () => {
  temp = await createTempDatabase();
  store = StateStore.open({ path: temp.path });
  store.inboundEvents.insert(inboundEvent());
});

afterEach(async () => {
  store.close();
  await removeTempDatabase(temp);
});

describe("TurnRepository 入队与领取", () => {
  it("新任务以 queued 状态入队", () => {
    const turn = store.turns.enqueue(turnInput());

    expect(turn).toMatchObject({
      id: "turn_01",
      botId: "support-bot",
      eventId: "evt_01",
      targetKey,
      state: "queued",
    });
    expect(turn.startedAt).toBeUndefined();
    expect(turn.finishedAt).toBeUndefined();
    expect(turn.error).toBeUndefined();
  });

  it("按创建顺序领取同一目标键的最旧任务", () => {
    store.turns.enqueue(turnInput({ id: "turn_02", createdAt: "2026-12-03T08:30:02.000Z" }));
    store.turns.enqueue(turnInput({ id: "turn_01", createdAt: "2026-12-03T08:30:01.000Z" }));

    const claimed = store.turns.claimNext(targetKey);

    expect(claimed?.id).toBe("turn_01");
    expect(claimed?.state).toBe("running");
    expect(claimed?.startedAt).toBeDefined();
    expect(store.turns.find("turn_02")?.state).toBe("queued");
  });

  it("没有排队任务时领取返回 undefined", () => {
    expect(store.turns.claimNext(targetKey)).toBeUndefined();
    expect(store.turns.claimNext("other-target")).toBeUndefined();
  });

  it("已有运行中任务时拒绝领取下一个", () => {
    store.inboundEvents.insert(inboundEvent({ eventId: "evt_02" }));
    store.turns.enqueue(turnInput({ createdAt: "2026-12-03T08:30:01.000Z" }));
    store.turns.enqueue(
      turnInput({ id: "turn_02", eventId: "evt_02", createdAt: "2026-12-03T08:30:05.000Z" }),
    );

    expect(store.turns.claimNext(targetKey)?.id).toBe("turn_01");
    expect(store.turns.claimNext(targetKey)).toBeUndefined();
    expect(store.turns.find("turn_02")?.state).toBe("queued");
  });

  it("数据库约束拒绝同一目标键的第二条 running", () => {
    store.inboundEvents.insert(inboundEvent({ eventId: "evt_02" }));
    store.turns.enqueue(turnInput());
    store.turns.enqueue(turnInput({ id: "turn_02", eventId: "evt_02" }));
    store.turns.claimNext(targetKey);

    const raw = new DatabaseSync(temp.path);
    expect(() =>
      raw.prepare("UPDATE turns SET state = 'running' WHERE id = 'turn_02'").run(),
    ).toThrow(/UNIQUE/);
    raw.close();
  });

  it("不同目标键的任务互不影响", () => {
    store.inboundEvents.insert(inboundEvent({ eventId: "evt_02" }));
    store.turns.enqueue(turnInput());
    store.turns.enqueue(turnInput({ id: "turn_02", eventId: "evt_02", targetKey: "other-target" }));

    expect(store.turns.claimNext("other-target")?.id).toBe("turn_02");
    expect(store.turns.find("turn_01")?.state).toBe("queued");
  });

  it("拒绝没有入站事件的任务", () => {
    expect(() => store.turns.enqueue(turnInput({ id: "turn_03", eventId: "evt_missing" }))).toThrow(
      /FOREIGN KEY/,
    );
  });

  it("拒绝重复的任务 ID", () => {
    store.turns.enqueue(turnInput());

    expect(() => store.turns.enqueue(turnInput())).toThrow(/UNIQUE|PRIMARY KEY/);
  });
});

describe("TurnRepository 状态更新", () => {
  it("成功结束时记录完成时间", () => {
    store.turns.enqueue(turnInput());
    store.turns.claimNext(targetKey);

    const turn = store.turns.updateState("turn_01", "succeeded");

    expect(turn.state).toBe("succeeded");
    expect(turn.startedAt).toBeDefined();
    expect(turn.finishedAt).toBeDefined();
    expect(turn.error).toBeUndefined();
  });

  it("失败时保存错误说明", () => {
    store.turns.enqueue(turnInput());

    const turn = store.turns.updateState("turn_01", "failed", { error: "模型请求超时" });

    expect(turn.state).toBe("failed");
    expect(turn.error).toBe("模型请求超时");
    expect(turn.finishedAt).toBeDefined();
  });

  it("取消任务记录完成时间", () => {
    store.turns.enqueue(turnInput());

    expect(store.turns.updateState("turn_01", "cancelled").finishedAt).toBeDefined();
  });

  it("排队中的任务不能直接标记为成功", () => {
    store.turns.enqueue(turnInput());

    expect(() => store.turns.updateState("turn_01", "succeeded")).toThrow(
      "Turn 不能从 queued 变更为 succeeded",
    );
  });

  it("终态不可再变更", () => {
    store.turns.enqueue(turnInput());
    store.turns.claimNext(targetKey);
    store.turns.updateState("turn_01", "succeeded");

    expect(() => store.turns.updateState("turn_01", "failed")).toThrow(
      "Turn 不能从 succeeded 变更为 failed",
    );
    expect(() => store.turns.updateState("turn_01", "cancelled")).toThrow(
      "Turn 不能从 succeeded 变更为 cancelled",
    );
  });

  it("updateState 不能产生 running 状态", () => {
    store.turns.enqueue(turnInput());
    // 故意绕过类型检查，验证运行时转换表也拒绝 running。
    const running = "running" as unknown as TurnFinalState;

    expect(() => store.turns.updateState("turn_01", running)).toThrow(
      "Turn 不能从 queued 变更为 running",
    );
  });

  it("更新不存在的任务直接报错", () => {
    expect(() => store.turns.updateState("missing", "succeeded")).toThrow("Turn 不存在：missing");
  });

  it("数据库拒绝未定义的状态", () => {
    store.turns.enqueue(turnInput());

    const raw = new DatabaseSync(temp.path);
    expect(() =>
      raw.prepare("UPDATE turns SET state = 'paused' WHERE id = 'turn_01'").run(),
    ).toThrow(/CHECK/);
    raw.close();
  });
});

describe("TurnRepository 查询", () => {
  it("按目标键和状态列出任务", () => {
    store.inboundEvents.insert(inboundEvent({ eventId: "evt_02" }));
    store.turns.enqueue(turnInput());
    store.turns.enqueue(turnInput({ id: "turn_02", eventId: "evt_02" }));

    expect(store.turns.listByTarget(targetKey).map((turn) => turn.id)).toEqual([
      "turn_01",
      "turn_02",
    ]);
    expect(store.turns.listByState("queued")).toHaveLength(2);
    expect(store.turns.countByState("queued")).toBe(2);
    expect(store.turns.countByState("running")).toBe(0);
  });

  it("保存入站消息负载", () => {
    const payload = JSON.stringify({ eventId: "evt_01", text: "入站内容" });
    store.turns.enqueue(turnInput({ payloadJson: payload }));

    expect(store.turns.require("turn_01").payloadJson).toBe(payload);
  });

  it("按最早任务时间列出有排队任务的目标键", () => {
    store.inboundEvents.insert(inboundEvent({ eventId: "evt_02" }));
    store.turns.enqueue(turnInput({ id: "turn_late", eventId: "evt_02", targetKey: "target-b" }));
    store.turns.enqueue(
      turnInput({ id: "turn_early", createdAt: "2026-12-03T08:30:01.000Z", targetKey: "target-a" }),
    );

    expect(store.turns.listQueuedTargets()).toEqual([
      { targetKey: "target-a", createdAt: "2026-12-03T08:30:01.000Z" },
      { targetKey: "target-b", createdAt: expect.any(String) },
    ]);
  });
});

describe("unknown 阻塞与显式处理", () => {
  it("存在 unknown 时不领取后续任务", () => {
    store.inboundEvents.insert(inboundEvent({ eventId: "evt_02" }));
    store.turns.enqueue(turnInput());
    store.turns.claimNext(targetKey);
    store.turns.updateState("turn_01", "unknown", { error: "结果未知" });
    store.turns.enqueue(turnInput({ id: "turn_02", eventId: "evt_02" }));

    expect(store.turns.claimNext(targetKey)).toBeUndefined();
  });

  it("丢弃 unknown 后解除阻塞", () => {
    store.inboundEvents.insert(inboundEvent({ eventId: "evt_02" }));
    store.turns.enqueue(turnInput());
    store.turns.claimNext(targetKey);
    store.turns.updateState("turn_01", "unknown");
    store.turns.enqueue(turnInput({ id: "turn_02", eventId: "evt_02" }));

    const resolved = store.turns.resolveUnknown("turn_01", "discard");

    expect(resolved.state).toBe("cancelled");
    expect(store.turns.claimNext(targetKey)?.id).toBe("turn_02");
  });

  it("重试 unknown 会重新排队", () => {
    store.turns.enqueue(turnInput());
    store.turns.claimNext(targetKey);
    store.turns.updateState("turn_01", "unknown");

    const resolved = store.turns.resolveUnknown("turn_01", "retry");

    expect(resolved.state).toBe("queued");
    expect(resolved.startedAt).toBeUndefined();
    expect(store.turns.claimNext(targetKey)?.id).toBe("turn_01");
  });

  it("只能显式处理 unknown 任务", () => {
    store.turns.enqueue(turnInput());

    expect(() => store.turns.resolveUnknown("turn_01", "discard")).toThrow(
      "只有 unknown 任务可以显式处理：turn_01",
    );
  });
});
