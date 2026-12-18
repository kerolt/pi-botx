import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { StateError } from "./errors.ts";
import { applyMigrations } from "./migrations.ts";

export const DEFAULT_BUSY_TIMEOUT_MS = 5000;

export interface OpenStateDatabaseOptions {
  path: string;
  busyTimeoutMs?: number;
}

/**
 * 打开状态库并执行迁移。使用 WAL、外键约束和 busy_timeout，
 * 迁移完成后返回可用的连接。
 */
export function openStateDatabase(options: OpenStateDatabaseOptions): DatabaseSync {
  const busyTimeoutMs = options.busyTimeoutMs ?? DEFAULT_BUSY_TIMEOUT_MS;

  if (!Number.isInteger(busyTimeoutMs) || busyTimeoutMs < 0) {
    throw new StateError(`busy_timeout 必须是非负整数，收到 ${busyTimeoutMs}`);
  }

  if (options.path !== ":memory:") {
    mkdirSync(dirname(options.path), { recursive: true, mode: 0o700 });
  }

  const db = new DatabaseSync(options.path);

  try {
    db.exec("PRAGMA journal_mode = WAL");
    db.exec("PRAGMA foreign_keys = ON");
    db.exec(`PRAGMA busy_timeout = ${busyTimeoutMs}`);
    db.exec("PRAGMA synchronous = NORMAL");

    applyMigrations(db);
  } catch (error) {
    db.close();
    throw error;
  }

  return db;
}
