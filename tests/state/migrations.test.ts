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

    expect(rows.map((row) => row.version)).toEqual([2, 3, 4, 5, 6, 7, 8]);
  });
});
