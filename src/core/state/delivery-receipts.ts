import type { DatabaseSync } from "node:sqlite";
import { StateError } from "./errors.ts";
import type { Row } from "./rows.ts";
import { readOptionalString, readString } from "./rows.ts";
import { nowIso } from "./time.ts";
import type { DeliveryReceiptInput, DeliveryReceiptRecord, DeliveryStatus } from "./types.ts";

const COLUMNS =
  "id, turn_id, target_key, bot_id, channel, status, platform_message_id, error, created_at";

/** 出站投递回执仓储。回执按 Turn 关联，状态区分成功、失败与未知。 */
export class DeliveryReceiptRepository {
  readonly #db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.#db = db;
  }

  insert(input: DeliveryReceiptInput): DeliveryReceiptRecord {
    const createdAt = input.createdAt ?? nowIso();

    this.#db
      .prepare(
        `
          INSERT INTO delivery_receipts (${COLUMNS})
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        `,
      )
      .run(
        input.id,
        input.turnId,
        input.targetKey,
        input.botId,
        input.channel,
        input.status,
        input.platformMessageId ?? null,
        input.error ?? null,
        createdAt,
      );

    return this.require(input.id);
  }

  find(id: string): DeliveryReceiptRecord | undefined {
    const row = this.#db.prepare(`SELECT ${COLUMNS} FROM delivery_receipts WHERE id = ?`).get(id);

    return row === undefined ? undefined : toDeliveryReceipt(row);
  }

  require(id: string): DeliveryReceiptRecord {
    const receipt = this.find(id);

    if (receipt === undefined) {
      throw new StateError(`投递回执不存在：${id}`);
    }

    return receipt;
  }

  listByTurn(turnId: string): DeliveryReceiptRecord[] {
    return this.#db
      .prepare(`SELECT ${COLUMNS} FROM delivery_receipts WHERE turn_id = ? ORDER BY created_at, id`)
      .all(turnId)
      .map((row: Row) => toDeliveryReceipt(row));
  }

  list(limit = 50): DeliveryReceiptRecord[] {
    return this.#db
      .prepare(`SELECT ${COLUMNS} FROM delivery_receipts ORDER BY created_at DESC, id LIMIT ?`)
      .all(limit)
      .map((row: Row) => toDeliveryReceipt(row));
  }
}

const STATUSES: readonly DeliveryStatus[] = ["delivered", "failed", "unknown"];

function toDeliveryReceipt(row: Row): DeliveryReceiptRecord {
  const status = readString(row, "status");

  if (!(STATUSES as readonly string[]).includes(status)) {
    throw new StateError(`未知的投递状态：${status}`);
  }

  const platformMessageId = readOptionalString(row, "platform_message_id");
  const error = readOptionalString(row, "error");

  return {
    id: readString(row, "id"),
    turnId: readString(row, "turn_id"),
    targetKey: readString(row, "target_key"),
    botId: readString(row, "bot_id"),
    channel: readString(row, "channel"),
    status: status as DeliveryStatus,
    ...(platformMessageId === undefined ? {} : { platformMessageId }),
    ...(error === undefined ? {} : { error }),
    createdAt: readString(row, "created_at"),
  };
}
