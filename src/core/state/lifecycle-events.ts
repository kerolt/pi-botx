import type { DatabaseSync } from "node:sqlite";
import { StateError } from "./errors.ts";
import { toLifecycleEventRecord, toLifecycleNoticeDeliveryRecord } from "./rows.ts";
import { nowIso } from "./time.ts";
import type {
  LifecycleEventInput,
  LifecycleEventKind,
  LifecycleEventRecord,
  LifecycleNoticeDeliveryInput,
  LifecycleNoticeDeliveryRecord,
} from "./types.ts";

const EVENT_COLUMNS = `
  id, kind, reason, service_result, exit_code, exit_status, invocation_id,
  occurred_at, decision, target_count, delivered_count, failed_count, unknown_count, detail
`;

const DELIVERY_COLUMNS = `
  id, event_id, bot_id, channel, target_key, status, platform_message_id, error, created_at
`;

/** 默认保留的生命周期事件上限，避免崩溃循环无限增长状态库。 */
export const MAX_LIFECYCLE_EVENTS = 200;

/** 生命周期事件与投递明细仓储。 */
export class LifecycleEventRepository {
  readonly #db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.#db = db;
  }

  /**
   * 写入一条生命周期事件及其投递明细，并按上限裁剪历史记录。
   * 在独立事务中提交，外键级联删除超量事件的明细。
   */
  record(
    event: LifecycleEventInput,
    deliveries: readonly LifecycleNoticeDeliveryInput[] = [],
    maxEvents = MAX_LIFECYCLE_EVENTS,
  ): LifecycleEventRecord {
    this.#db.exec("BEGIN IMMEDIATE");
    try {
      this.#db
        .prepare(
          `
            INSERT INTO lifecycle_events (
              id, kind, reason, service_result, exit_code, exit_status, invocation_id,
              occurred_at, decision, target_count, delivered_count, failed_count, unknown_count, detail
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          `,
        )
        .run(
          event.id,
          event.kind,
          event.reason,
          event.serviceResult ?? null,
          event.exitCode ?? null,
          event.exitStatus ?? null,
          event.invocationId ?? null,
          event.occurredAt,
          event.decision,
          event.targetCount,
          event.deliveredCount,
          event.failedCount,
          event.unknownCount,
          event.detail ?? null,
        );

      const insertDelivery = this.#db.prepare(
        `
          INSERT INTO lifecycle_notice_deliveries (
            id, event_id, bot_id, channel, target_key, status, platform_message_id, error, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        `,
      );

      for (const delivery of deliveries) {
        insertDelivery.run(
          delivery.id,
          event.id,
          delivery.botId,
          delivery.channel,
          delivery.targetKey,
          delivery.status,
          delivery.platformMessageId ?? null,
          delivery.error ?? null,
          delivery.createdAt ?? nowIso(),
        );
      }

      if (maxEvents > 0) {
        this.#db
          .prepare(
            `
              DELETE FROM lifecycle_events
              WHERE rowid NOT IN (
                SELECT rowid FROM lifecycle_events
                ORDER BY occurred_at DESC, rowid DESC
                LIMIT ?
              )
            `,
          )
          .run(maxEvents);
      }

      this.#db.exec("COMMIT");
    } catch (error) {
      this.#db.exec("ROLLBACK");
      throw error;
    }

    const saved = this.find(event.id);
    if (saved === undefined) {
      throw new StateError(`生命周期事件写入后未找到：${event.id}`);
    }

    return saved;
  }

  find(id: string): LifecycleEventRecord | undefined {
    const row = this.#db
      .prepare(`SELECT ${EVENT_COLUMNS} FROM lifecycle_events WHERE id = ?`)
      .get(id);

    return row === undefined ? undefined : toLifecycleEventRecord(row);
  }

  /** 最近一条生命周期事件（按时间与插入顺序倒序）。 */
  latest(): LifecycleEventRecord | undefined {
    const row = this.#db
      .prepare(
        `SELECT ${EVENT_COLUMNS} FROM lifecycle_events ORDER BY occurred_at DESC, rowid DESC LIMIT 1`,
      )
      .get();

    return row === undefined ? undefined : toLifecycleEventRecord(row);
  }

  /** 指定类型的最近一条生命周期事件。 */
  latestByKind(kind: LifecycleEventKind): LifecycleEventRecord | undefined {
    const row = this.#db
      .prepare(
        `
          SELECT ${EVENT_COLUMNS}
          FROM lifecycle_events
          WHERE kind = ?
          ORDER BY occurred_at DESC, rowid DESC
          LIMIT 1
        `,
      )
      .get(kind);

    return row === undefined ? undefined : toLifecycleEventRecord(row);
  }

  /** 查询最近一条已发送的生命周期事件，可按类型与排除原因过滤。 */
  latestSent(
    options: { kind?: LifecycleEventKind; excludeReasons?: readonly string[] } = {},
  ): LifecycleEventRecord | undefined {
    const conditions = ["decision = 'sent'"];
    const params: string[] = [];

    if (options.kind !== undefined) {
      conditions.push("kind = ?");
      params.push(options.kind);
    }

    if (options.excludeReasons !== undefined && options.excludeReasons.length > 0) {
      const placeholders = options.excludeReasons.map(() => "?").join(", ");
      conditions.push(`reason NOT IN (${placeholders})`);
      params.push(...options.excludeReasons);
    }

    const row = this.#db
      .prepare(
        `
          SELECT ${EVENT_COLUMNS}
          FROM lifecycle_events
          WHERE ${conditions.join(" AND ")}
          ORDER BY occurred_at DESC, rowid DESC
          LIMIT 1
        `,
      )
      .get(...params);

    return row === undefined ? undefined : toLifecycleEventRecord(row);
  }

  /** 检查同一运行实例是否已经记录过同类型事件。 */
  hasInvocationEvent(invocationId: string, kind: LifecycleEventKind): boolean {
    const row = this.#db
      .prepare(
        `
          SELECT 1 AS present
          FROM lifecycle_events
          WHERE invocation_id = ? AND kind = ?
          LIMIT 1
        `,
      )
      .get(invocationId, kind);

    return row !== undefined;
  }

  list(limit = 50): LifecycleEventRecord[] {
    return this.#db
      .prepare(
        `
          SELECT ${EVENT_COLUMNS}
          FROM lifecycle_events
          ORDER BY occurred_at DESC, rowid DESC
          LIMIT ?
        `,
      )
      .all(limit)
      .map((row) => toLifecycleEventRecord(row));
  }

  listDeliveries(eventId: string): LifecycleNoticeDeliveryRecord[] {
    return this.#db
      .prepare(
        `
          SELECT ${DELIVERY_COLUMNS}
          FROM lifecycle_notice_deliveries
          WHERE event_id = ?
          ORDER BY created_at, rowid
        `,
      )
      .all(eventId)
      .map((row) => toLifecycleNoticeDeliveryRecord(row));
  }
}
