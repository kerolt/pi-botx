import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DEFAULT_BUSY_TIMEOUT_MS } from "../../src/core/state/database.ts";
import { LATEST_SCHEMA_VERSION } from "../../src/core/state/migrations.ts";
import { StateStore } from "../../src/core/state/store.ts";
import { bindingInput, inboundEvent, turnInput } from "./fixtures.ts";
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

describe("StateStore", () => {
  it("应用迁移并启用 WAL、外键与 busy_timeout", () => {
    expect(store.info()).toEqual({
      schemaVersion: LATEST_SCHEMA_VERSION,
      journalMode: "wal",
      foreignKeys: true,
      busyTimeoutMs: DEFAULT_BUSY_TIMEOUT_MS,
    });
  });

  it("允许自定义 busy_timeout", () => {
    const custom = StateStore.open({ path: temp.path, busyTimeoutMs: 250 });

    expect(custom.info().busyTimeoutMs).toBe(250);
    custom.close();
  });

  it("拒绝非法的 busy_timeout", () => {
    expect(() => StateStore.open({ path: temp.path, busyTimeoutMs: -1 })).toThrow(
      "busy_timeout 必须是非负整数",
    );
  });

  it("重复打开不会重复执行迁移", async () => {
    store.close();
    store = StateStore.open({ path: temp.path });

    const raw = new DatabaseSync(temp.path);
    const rows = raw.prepare("SELECT version, name FROM schema_migrations ORDER BY version").all();
    raw.close();

    expect(rows).toHaveLength(LATEST_SCHEMA_VERSION);
    expect(rows[0]).toEqual({ version: 1, name: "initial_state" });
    expect(rows[1]).toEqual({ version: 2, name: "single_running_turn" });
    expect(rows[2]).toEqual({ version: 3, name: "gateway_payload_and_persona" });
    expect(rows[3]).toEqual({ version: 4, name: "delivery_receipts" });
    expect(store.schemaVersion()).toBe(LATEST_SCHEMA_VERSION);
  });

  it("迁移 2 创建每个目标键最多一条 running 的部分唯一索引", () => {
    const raw = new DatabaseSync(temp.path);
    const indexes = raw
      .prepare(
        "SELECT name, sql FROM sqlite_master WHERE type = 'index' AND name = 'turns_one_running_per_target'",
      )
      .all();
    raw.close();

    expect(indexes).toHaveLength(1);
    expect(String(indexes[0]?.sql)).toContain("WHERE state = 'running'");
    expect(String(indexes[0]?.sql)).toContain("UNIQUE");
  });

  it("数据在关闭并重新打开后保留", async () => {
    store.inboundEvents.insert(inboundEvent());
    store.bindings.upsert(bindingInput());
    store.turns.enqueue(turnInput());
    store.close();

    store = StateStore.open({ path: temp.path });

    expect(store.inboundEvents.has("support-bot", "evt_01")).toBe(true);
    expect(store.bindings.findByTargetKey(bindingInput().targetKey)?.personaId).toBe(
      "support-engineer",
    );
    expect(store.turns.find("turn_01")?.state).toBe("queued");
  });
});
