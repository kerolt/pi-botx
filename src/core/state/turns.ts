import type { DatabaseSync } from "node:sqlite";
import { StateError } from "./errors.ts";
import { type Row, readString, toTurn } from "./rows.ts";
import { nowIso } from "./time.ts";
import {
  assertTurnTransition,
  type EnqueueTurnInput,
  type QueuedTarget,
  type Turn,
  type TurnFinalState,
  type TurnResolutionAction,
  type TurnState,
  type TurnUpdateOptions,
} from "./types.ts";

const COLUMNS =
  "id, bot_id, event_id, target_key, state, created_at, updated_at, started_at, finished_at, error, payload_json";

const INTERRUPTED_ERROR = "进程重启时 Turn 正在执行，结果未知";

/** 任务仓储。每个目标键拥有独立的排队任务，领取时按创建顺序串行执行。 */
export class TurnRepository {
  readonly #db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.#db = db;
  }

  enqueue(input: EnqueueTurnInput): Turn {
    const now = input.createdAt ?? nowIso();
    const state = input.state ?? "queued";
    const finishedAt = state === "cancelled" ? now : null;

    this.#db
      .prepare(
        `
          INSERT INTO turns (id, bot_id, event_id, target_key, state, created_at, updated_at, finished_at, payload_json)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        `,
      )
      .run(
        input.id,
        input.botId,
        input.eventId,
        input.targetKey,
        state,
        now,
        now,
        finishedAt,
        input.payloadJson ?? null,
      );

    return this.require(input.id);
  }

  /**
   * 领取目标键最旧的排队任务并标记为运行中。
   * 同一目标键已有运行中任务或待处理的结果未知任务时返回 `undefined`，
   * 保证会话串行并且 unknown 必须被显式处理。
   */
  claimNext(targetKey: string): Turn | undefined {
    let claimedId: string | undefined;

    this.#db.exec("BEGIN IMMEDIATE");
    try {
      const blocking = this.#db
        .prepare(
          `
            SELECT 1 AS blocking FROM turns
            WHERE target_key = ? AND state IN ('running', 'unknown')
            LIMIT 1
          `,
        )
        .get(targetKey);

      if (blocking === undefined) {
        const row = this.#db
          .prepare(
            `
              SELECT ${COLUMNS} FROM turns
              WHERE target_key = ? AND state = 'queued'
              ORDER BY created_at, id
              LIMIT 1
            `,
          )
          .get(targetKey);

        if (row !== undefined) {
          const turn = toTurn(row);
          const now = nowIso();

          const result = this.#db
            .prepare(
              `
                UPDATE turns
                SET state = 'running', started_at = ?, finished_at = NULL, error = NULL, updated_at = ?
                WHERE id = ? AND state = 'queued'
              `,
            )
            .run(now, now, turn.id);

          if (Number(result.changes) !== 1) {
            throw new StateError(`Turn 领取失败，状态已变化：${turn.id}`);
          }

          claimedId = turn.id;
        }
      }

      this.#db.exec("COMMIT");
    } catch (error) {
      this.#db.exec("ROLLBACK");
      throw error;
    }

    return claimedId === undefined ? undefined : this.require(claimedId);
  }

  /**
   * 按严格状态转换更新任务。只允许从 `queued` 或 `running` 进入终态，
   * 更新语句带原状态条件，避免与并发写入产生竞态。
   */
  updateState(id: string, state: TurnFinalState, options: TurnUpdateOptions = {}): Turn {
    const existing = this.require(id);
    assertTurnTransition(existing.state, state);

    const now = nowIso();
    const error = options.error ?? existing.error ?? null;

    const result = this.#db
      .prepare(
        `
          UPDATE turns
          SET state = ?, finished_at = ?, error = ?, updated_at = ?
          WHERE id = ? AND state = ?
        `,
      )
      .run(state, now, error, now, id, existing.state);

    if (Number(result.changes) !== 1) {
      throw new StateError(`Turn 状态已变化，更新被拒绝：${id}`);
    }

    return this.require(id);
  }

  find(id: string): Turn | undefined {
    const row = this.#db.prepare(`SELECT ${COLUMNS} FROM turns WHERE id = ?`).get(id);

    return row === undefined ? undefined : toTurn(row);
  }

  require(id: string): Turn {
    const turn = this.find(id);

    if (turn === undefined) {
      throw new StateError(`Turn 不存在：${id}`);
    }

    return turn;
  }

  listByTarget(targetKey: string): Turn[] {
    return this.#db
      .prepare(`SELECT ${COLUMNS} FROM turns WHERE target_key = ? ORDER BY created_at, id`)
      .all(targetKey)
      .map((row: Row) => toTurn(row));
  }

  listByState(state: TurnState): Turn[] {
    return this.#db
      .prepare(`SELECT ${COLUMNS} FROM turns WHERE state = ? ORDER BY created_at, id`)
      .all(state)
      .map((row: Row) => toTurn(row));
  }

  countByState(state: TurnState): number {
    const row = this.#db.prepare("SELECT COUNT(*) AS count FROM turns WHERE state = ?").get(state);

    return Number(row?.count ?? 0);
  }

  /** 列出有排队任务的目标键，按最早任务时间排序。 */
  listQueuedTargets(): QueuedTarget[] {
    return this.#db
      .prepare(
        `
          SELECT target_key, MIN(created_at) AS created_at
          FROM turns
          WHERE state = 'queued'
          GROUP BY target_key
          ORDER BY created_at, target_key
        `,
      )
      .all()
      .map((row: Row) => ({
        targetKey: readString(row, "target_key"),
        createdAt: readString(row, "created_at"),
      }));
  }

  /**
   * 显式处理结果未知的任务。`retry` 放回队列，`discard` 标记为取消，
   * 两者都会解除对后续任务的阻塞。
   */
  resolveUnknown(id: string, action: TurnResolutionAction): Turn {
    const turn = this.require(id);

    if (turn.state !== "unknown") {
      throw new StateError(`只有 unknown 任务可以显式处理：${id}`);
    }

    const now = nowIso();
    const result =
      action === "retry"
        ? this.#db
            .prepare(
              `
                UPDATE turns
                SET state = 'queued', started_at = NULL, finished_at = NULL, error = NULL, updated_at = ?
                WHERE id = ? AND state = 'unknown'
              `,
            )
            .run(now, id)
        : this.#db
            .prepare(
              `
                UPDATE turns
                SET state = 'cancelled',
                    finished_at = COALESCE(finished_at, ?),
                    error = COALESCE(error, '结果未知的任务已被丢弃'),
                    updated_at = ?
                WHERE id = ? AND state = 'unknown'
              `,
            )
            .run(now, now, id);

    if (Number(result.changes) !== 1) {
      throw new StateError(`Turn 状态已变化，处理被拒绝：${id}`);
    }

    return this.require(id);
  }

  /**
   * 重启恢复：正在执行的任务结果无法确认，统一标记为 `unknown`；
   * 排队中的任务保持原状，等网关重新调度。
   */
  recoverInterruptedTurns(): number {
    const now = nowIso();
    const result = this.#db
      .prepare(
        `
          UPDATE turns
          SET state = 'unknown',
              error = COALESCE(error, ?),
              finished_at = COALESCE(finished_at, ?),
              updated_at = ?
          WHERE state = 'running'
        `,
      )
      .run(INTERRUPTED_ERROR, now, now);

    return Number(result.changes);
  }
}
