import type { DatabaseSync } from "node:sqlite";
import { StateError } from "./errors.ts";
import { nowIso } from "./time.ts";

export interface ChatWorkspace {
  chatKey: string;
  workspace: string;
  updatedAt: string;
}

export class WorkspaceRepository {
  readonly #db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.#db = db;
  }

  findByChatKey(chatKey: string): ChatWorkspace | undefined {
    const row = this.#db
      .prepare("SELECT chat_key, workspace, updated_at FROM chat_workspaces WHERE chat_key = ?")
      .get(chatKey);
    return row === undefined ? undefined : this.#row(row);
  }

  upsert(chatKey: string, workspace: string): ChatWorkspace {
    const updatedAt = nowIso();
    this.#db
      .prepare(`
      INSERT INTO chat_workspaces (chat_key, workspace, updated_at) VALUES (?, ?, ?)
      ON CONFLICT (chat_key) DO UPDATE SET workspace = excluded.workspace, updated_at = excluded.updated_at
    `)
      .run(chatKey, workspace, updatedAt);
    return this.findByChatKey(chatKey) as ChatWorkspace;
  }

  delete(chatKey: string): boolean {
    const result = this.#db.prepare("DELETE FROM chat_workspaces WHERE chat_key = ?").run(chatKey);
    return Number(result.changes) > 0;
  }

  list(): ChatWorkspace[] {
    return this.#db
      .prepare("SELECT chat_key, workspace, updated_at FROM chat_workspaces ORDER BY chat_key")
      .all()
      .map((row) => this.#row(row));
  }

  #row(row: Record<string, unknown>): ChatWorkspace {
    if (
      typeof row.chat_key !== "string" ||
      typeof row.workspace !== "string" ||
      typeof row.updated_at !== "string"
    ) {
      throw new StateError("chat_workspaces 行数据无效");
    }
    return { chatKey: row.chat_key, workspace: row.workspace, updatedAt: row.updated_at };
  }
}
