import type { DatabaseSync } from "node:sqlite";
import type { InboundEventRecord } from "./types.ts";

const INSERT_SQL = `
  INSERT INTO inbound_events (bot_id, event_id, target_key, received_at)
  VALUES (?, ?, ?, ?)
  ON CONFLICT (bot_id, event_id) DO NOTHING
`;

/**
 * 入站事件仓储。`(bot_id, event_id)` 是主键，
 * 插入结果直接表示该事件是否是第一次被接受。
 */
export class InboundEventRepository {
  readonly #db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.#db = db;
  }

  /** 首次插入返回 `true`，重复事件返回 `false`。 */
  insert(event: InboundEventRecord): boolean {
    const result = this.#db
      .prepare(INSERT_SQL)
      .run(event.botId, event.eventId, event.targetKey, event.receivedAt);

    return Number(result.changes) === 1;
  }

  has(botId: string, eventId: string): boolean {
    const row = this.#db
      .prepare("SELECT 1 AS present FROM inbound_events WHERE bot_id = ? AND event_id = ?")
      .get(botId, eventId);

    return row !== undefined;
  }
}
