import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { LATEST_SCHEMA_VERSION } from "../../src/core/state/migrations.ts";
import { StateStore } from "../../src/core/state/store.ts";
import { createTempDatabase, removeTempDatabase, type TempDatabase } from "./temp.ts";

const APPLIED_AT = "2026-12-03T08:30:00.000Z";

let temp: TempDatabase;

beforeEach(async () => {
  temp = await createTempDatabase();
  const store = StateStore.open({ path: temp.path });
  store.close();
});

afterEach(async () => {
  await removeTempDatabase(temp);
});

function mutateMigrations(statements: readonly string[]): void {
  const db = new DatabaseSync(temp.path);
  for (const statement of statements) {
    db.exec(statement);
  }
  db.close();
}

describe("迁移版本校验", () => {
  it("拒绝高于程序支持的版本", () => {
    mutateMigrations([
      "DELETE FROM schema_migrations",
      `INSERT INTO schema_migrations (version, name, applied_at) VALUES (${LATEST_SCHEMA_VERSION + 1}, 'future', '${APPLIED_AT}')`,
    ]);

    expect(() => StateStore.open({ path: temp.path })).toThrow(
      `状态库版本 ${LATEST_SCHEMA_VERSION + 1} 高于程序支持版本 ${LATEST_SCHEMA_VERSION}`,
    );
  });

  it("拒绝未知迁移版本", () => {
    mutateMigrations([
      `INSERT INTO schema_migrations (version, name, applied_at) VALUES (0, 'unknown', '${APPLIED_AT}')`,
    ]);

    expect(() => StateStore.open({ path: temp.path })).toThrow("状态库包含未知迁移版本 0");
    expect(() => StateStore.open({ path: temp.path })).toThrow(
      `数据库版本 ${LATEST_SCHEMA_VERSION}`,
    );
  });

  it("拒绝不连续的已应用版本", () => {
    mutateMigrations(["DELETE FROM schema_migrations WHERE version = 1"]);

    expect(() => StateStore.open({ path: temp.path })).toThrow("状态库迁移版本不连续，缺少版本 1");
  });

  it("错误同时报告数据库版本与程序支持版本", () => {
    mutateMigrations(["DELETE FROM schema_migrations WHERE version = 1"]);

    expect(() => StateStore.open({ path: temp.path })).toThrow(
      `数据库版本 ${LATEST_SCHEMA_VERSION}，程序支持版本 ${LATEST_SCHEMA_VERSION}`,
    );
  });

  it("拒绝后数据库内容保持不变", () => {
    mutateMigrations(["DELETE FROM schema_migrations WHERE version = 1"]);

    expect(() => StateStore.open({ path: temp.path })).toThrow();

    const db = new DatabaseSync(temp.path);
    const rows = db.prepare("SELECT version FROM schema_migrations ORDER BY version").all();
    db.close();

    expect(rows.map((row) => row.version)).toEqual([2, 3, 4, 5, 6, 7, 8, 9, 10]);
  });
});

describe("迁移版本 9", () => {
  const chatKey = "support-bot\u0001feishu\u0001tenant-100\u0001oc_keep\u0001";
  const threadKey = "support-bot\u0001feishu\u0001tenant-100\u0001oc_keep\u0001omt_topic";

  function createVersion8Database(targets: Array<{ key: string; workspace: string }>): void {
    const db = new DatabaseSync(temp.path);
    db.exec("DROP TABLE lifecycle_notice_deliveries");
    db.exec("DROP TABLE lifecycle_events");
    db.exec("DROP INDEX inbound_events_conversation_type");
    db.exec("ALTER TABLE inbound_events DROP COLUMN conversation_type");
    db.exec("DROP TABLE chat_workspaces");
    db.exec(`
      CREATE TABLE target_workspaces (
        target_key TEXT PRIMARY KEY,
        workspace TEXT NOT NULL,
        updated_at TEXT NOT NULL
      ) STRICT
    `);
    db.exec("DELETE FROM schema_migrations WHERE version >= 9");
    const insert = db.prepare(
      "INSERT INTO target_workspaces (target_key, workspace, updated_at) VALUES (?, ?, ?)",
    );

    for (const target of targets) {
      insert.run(target.key, target.workspace, APPLIED_AT);
    }

    db.close();
  }

  it("把旧表无话题记录复制到 chat_workspaces 并删除旧表", () => {
    createVersion8Database([
      { key: chatKey, workspace: "/tmp/chat-workspace" },
      { key: threadKey, workspace: "/tmp/thread-workspace" },
    ]);

    const reopened = StateStore.open({ path: temp.path });
    const rows = reopened.workspaces.list();
    reopened.close();

    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ chatKey, workspace: "/tmp/chat-workspace" });
    expect(rows[0]?.updatedAt).toBe(APPLIED_AT);

    const db = new DatabaseSync(temp.path);
    const oldTable = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'target_workspaces'")
      .get();
    const newTable = db
      .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'chat_workspaces'")
      .get();
    const columns = db.prepare("PRAGMA table_info(chat_workspaces)").all();
    db.close();

    expect(oldTable).toBeUndefined();
    expect(typeof newTable?.sql).toBe("string");
    expect(String(newTable?.sql)).toContain("STRICT");
    expect(columns.map((column) => column.name)).toEqual(["chat_key", "workspace", "updated_at"]);
    expect(columns.every((column) => column.notnull === 1)).toBe(true);
    expect(columns[0]?.pk).toBe(1);
  });
});

describe("迁移版本 10", () => {
  const directKey = "support-bot\u0001feishu\u0001tenant-100\u0001oc_direct\u0001";
  const groupKey = "support-bot\u0001feishu\u0001tenant-100\u0001oc_group\u0001";
  const interactionDirectKey =
    "support-bot\u0001feishu\u0001tenant-100\u0001oc_direct_interact\u0001";

  it("回填 inbound_events.conversation_type 并创建生命周期事件表", () => {
    const db = new DatabaseSync(temp.path);
    db.exec("DROP TABLE lifecycle_notice_deliveries");
    db.exec("DROP TABLE lifecycle_events");
    db.exec("DROP INDEX inbound_events_conversation_type");
    db.exec("ALTER TABLE inbound_events DROP COLUMN conversation_type");
    db.exec("DELETE FROM schema_migrations WHERE version >= 10");

    db.prepare(
      "INSERT INTO inbound_events (bot_id, event_id, target_key, received_at) VALUES (?, ?, ?, ?)",
    ).run("support-bot", "evt-direct", directKey, APPLIED_AT);
    db.prepare(
      "INSERT INTO turns (id, bot_id, event_id, target_key, state, created_at, updated_at, payload_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    ).run(
      "turn-direct",
      "support-bot",
      "evt-direct",
      directKey,
      "succeeded",
      APPLIED_AT,
      APPLIED_AT,
      JSON.stringify({ conversation: { type: "direct" } }),
    );

    db.prepare(
      "INSERT INTO inbound_events (bot_id, event_id, target_key, received_at) VALUES (?, ?, ?, ?)",
    ).run("support-bot", "evt-group", groupKey, APPLIED_AT);
    db.prepare(
      "INSERT INTO turns (id, bot_id, event_id, target_key, state, created_at, updated_at, payload_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    ).run(
      "turn-group",
      "support-bot",
      "evt-group",
      groupKey,
      "succeeded",
      APPLIED_AT,
      APPLIED_AT,
      JSON.stringify({ conversation: { type: "group" } }),
    );

    db.prepare(
      "INSERT INTO inbound_events (bot_id, event_id, target_key, received_at) VALUES (?, ?, ?, ?)",
    ).run("support-bot", "evt-interact", interactionDirectKey, APPLIED_AT);
    db.prepare(
      "INSERT INTO interactions (request_id, bot_id, target_key, conversation_type, request_json, state, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
    ).run("req-1", "support-bot", interactionDirectKey, "direct", "{}", "answered", APPLIED_AT);
    db.close();

    const reopened = StateStore.open({ path: temp.path });
    const directKeys = reopened.inboundEvents.listDistinctTargetKeysByConversationType("direct");
    const groupKeys = reopened.inboundEvents.listDistinctTargetKeysByConversationType("group");
    expect(reopened.schemaVersion()).toBe(10);
    expect(reopened.lifecycleEvents.latest()).toBeUndefined();
    reopened.close();

    expect(directKeys).toEqual([directKey, interactionDirectKey].sort());
    expect(groupKeys).toEqual([groupKey]);
  });
});
