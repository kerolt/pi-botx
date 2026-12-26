import type { DatabaseSync } from "node:sqlite";
import { readString } from "./rows.ts";
import type { InboundEventRecord } from "./types.ts";

const INSERT_SQL = `
  INSERT INTO inbound_events (bot_id, event_id, target_key, received_at, conversation_type)
  VALUES (?, ?, ?, ?, ?)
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
      .run(
        event.botId,
        event.eventId,
        event.targetKey,
        event.receivedAt,
        event.conversationType ?? null,
      );

    return Number(result.changes) === 1;
  }

  has(botId: string, eventId: string): boolean {
    const row = this.#db
      .prepare("SELECT 1 AS present FROM inbound_events WHERE bot_id = ? AND event_id = ?")
      .get(botId, eventId);

    return row !== undefined;
  }

  /** 列出指定会话类型下已去重的目标键，供生命周期私聊目标解析使用。 */
  listDistinctTargetKeysByConversationType(conversationType: string): string[] {
    return this.#db
      .prepare(
        `
          SELECT DISTINCT target_key
          FROM inbound_events
          WHERE conversation_type = ?
          ORDER BY target_key
        `,
      )
      .all(conversationType)
      .map((row) => readString(row, "target_key"));
  }
}
