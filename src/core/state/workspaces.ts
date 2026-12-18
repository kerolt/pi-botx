import type { DatabaseSync } from "node:sqlite";
import { StateError } from "./errors.ts";
import { nowIso } from "./time.ts";

export interface TargetWorkspace {
  targetKey: string;
  workspace: string;
  updatedAt: string;
}

export class WorkspaceRepository {
  readonly #db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.#db = db;
  }

  findByTargetKey(targetKey: string): TargetWorkspace | undefined {
    const row = this.#db
      .prepare(
        "SELECT target_key, workspace, updated_at FROM target_workspaces WHERE target_key = ?",
      )
      .get(targetKey);
    return row === undefined ? undefined : this.#row(row);
  }

  upsert(targetKey: string, workspace: string): TargetWorkspace {
    const updatedAt = nowIso();
    this.#db
      .prepare(`
      INSERT INTO target_workspaces (target_key, workspace, updated_at) VALUES (?, ?, ?)
      ON CONFLICT (target_key) DO UPDATE SET workspace = excluded.workspace, updated_at = excluded.updated_at
    `)
      .run(targetKey, workspace, updatedAt);
    return this.findByTargetKey(targetKey) as TargetWorkspace;
  }

  delete(targetKey: string): boolean {
    const result = this.#db
      .prepare("DELETE FROM target_workspaces WHERE target_key = ?")
      .run(targetKey);
    return Number(result.changes) > 0;
  }

  list(): TargetWorkspace[] {
    return this.#db
      .prepare(
        "SELECT target_key, workspace, updated_at FROM target_workspaces ORDER BY target_key",
      )
      .all()
      .map((row) => this.#row(row));
  }

  #row(row: Record<string, unknown>): TargetWorkspace {
    if (
      typeof row.target_key !== "string" ||
      typeof row.workspace !== "string" ||
      typeof row.updated_at !== "string"
    ) {
      throw new StateError("target_workspaces 行数据无效");
    }
    return { targetKey: row.target_key, workspace: row.workspace, updatedAt: row.updated_at };
  }
}
