import type { DatabaseSync } from "node:sqlite";
import { StateError } from "./errors.ts";
import { type Row, readOptionalString, readString } from "./rows.ts";
import { nowIso } from "./time.ts";
import {
  INTERACTION_STATES,
  type InteractionCreateInput,
  type InteractionFinalState,
  type InteractionRecord,
  type InteractionState,
} from "./types.ts";

const COLUMNS =
  "request_id, bot_id, target_key, turn_id, conversation_type, request_json, state, created_at, settled_at, answer_json";

/**
 * 交互请求仓储。请求只能从 `pending` 进入 `answered`、`cancelled` 或 `expired`，
 * 非法转换直接终止。
 */
export class InteractionRepository {
  readonly #db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.#db = db;
  }

  create(input: InteractionCreateInput): InteractionRecord {
    const createdAt = input.createdAt ?? nowIso();

    this.#db
      .prepare(
        `
          INSERT INTO interactions (${COLUMNS})
          VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, NULL, NULL)
        `,
      )
      .run(
        input.requestId,
        input.botId,
        input.targetKey,
        input.turnId ?? null,
        input.conversationType ?? null,
        input.requestJson,
        createdAt,
      );

    return this.require(input.requestId);
  }

  find(requestId: string): InteractionRecord | undefined {
    const row = this.#db
      .prepare(`SELECT ${COLUMNS} FROM interactions WHERE request_id = ?`)
      .get(requestId);

    return row === undefined ? undefined : toInteraction(row);
  }

  require(requestId: string): InteractionRecord {
    const record = this.find(requestId);

    if (record === undefined) {
      throw new StateError(`交互请求不存在：${requestId}`);
    }

    return record;
  }

  /** 按目标键取最早的等待中请求。 */
  findPending(targetKey: string): InteractionRecord | undefined {
    const row = this.#db
      .prepare(
        `
          SELECT ${COLUMNS} FROM interactions
          WHERE target_key = ? AND state = 'pending'
          ORDER BY created_at, request_id
          LIMIT 1
        `,
      )
      .get(targetKey);

    return row === undefined ? undefined : toInteraction(row);
  }

  listByTarget(targetKey: string): InteractionRecord[] {
    return this.#db
      .prepare(
        `SELECT ${COLUMNS} FROM interactions WHERE target_key = ? ORDER BY created_at, request_id`,
      )
      .all(targetKey)
      .map((row: Row) => toInteraction(row));
  }

  /**
   * 结算一个等待中的请求。请求不存在或已经结算时抛出 `StateError`，
   * 避免同一请求被二次结算。
   */
  settle(requestId: string, state: InteractionFinalState, answerJson?: string): InteractionRecord {
    const settled = this.settleIfPending(requestId, state, answerJson);

    if (settled === undefined) {
      const existing = this.find(requestId);

      if (existing === undefined) {
        throw new StateError(`交互请求不存在：${requestId}`);
      }

      throw new StateError(`交互请求已经是 ${existing.state}：${requestId}`);
    }

    return settled;
  }

  /** 等待中时结算并返回记录，否则返回 undefined。 */
  settleIfPending(
    requestId: string,
    state: InteractionFinalState,
    answerJson?: string,
  ): InteractionRecord | undefined {
    this.#db
      .prepare(
        `
          UPDATE interactions
          SET state = ?, settled_at = ?, answer_json = ?
          WHERE request_id = ? AND state = 'pending'
        `,
      )
      .run(state, nowIso(), answerJson ?? null, requestId);

    const record = this.find(requestId);

    return record?.state === state ? record : undefined;
  }

  /** 全部等待中的请求，按创建时间排序。 */
  listPending(): InteractionRecord[] {
    return this.#db
      .prepare(
        `SELECT ${COLUMNS} FROM interactions WHERE state = 'pending' ORDER BY created_at, request_id`,
      )
      .all()
      .map((row: Row) => toInteraction(row));
  }

  /** 把目标键上所有等待中的请求标记为取消，返回被取消的记录。 */
  cancelPending(
    targetKey: string,
    state: InteractionFinalState = "cancelled",
  ): InteractionRecord[] {
    const pending = this.listByTarget(targetKey).filter((record) => record.state === "pending");
    const cancelled: InteractionRecord[] = [];

    for (const record of pending) {
      const settled = this.settleIfPending(record.requestId, state);

      if (settled !== undefined) {
        cancelled.push(settled);
      }
    }

    return cancelled;
  }

  /** 启动恢复：进程退出前遗留的等待中请求一律取消，返回数量。 */
  recoverPending(): number {
    const pending = this.#db
      .prepare("SELECT request_id FROM interactions WHERE state = 'pending'")
      .all()
      .map((row) => readString(row as Row, "request_id"));

    for (const requestId of pending) {
      this.settle(requestId, "cancelled");
    }

    return pending.length;
  }
}

function toInteraction(row: Row): InteractionRecord {
  const state = readString(row, "state");

  if (!(INTERACTION_STATES as readonly string[]).includes(state)) {
    throw new StateError(`未知的交互状态：${state}`);
  }

  const settledAt = readOptionalString(row, "settled_at");
  const answerJson = readOptionalString(row, "answer_json");
  const turnId = readOptionalString(row, "turn_id");
  const conversationType = readOptionalString(row, "conversation_type");

  return {
    requestId: readString(row, "request_id"),
    botId: readString(row, "bot_id"),
    targetKey: readString(row, "target_key"),
    ...(turnId === undefined ? {} : { turnId }),
    ...(conversationType === undefined ? {} : { conversationType }),
    requestJson: readString(row, "request_json"),
    state: state as InteractionState,
    createdAt: readString(row, "created_at"),
    ...(settledAt === undefined ? {} : { settledAt }),
    ...(answerJson === undefined ? {} : { answerJson }),
  };
}
