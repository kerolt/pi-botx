import type { DatabaseSync } from "node:sqlite";
import { StateError } from "./errors.ts";
import { type Row, toSessionBinding } from "./rows.ts";
import { nowIso } from "./time.ts";
import type { SessionBinding, SessionBindingInput } from "./types.ts";

const COLUMNS =
  "target_key, bot_id, channel, tenant_or_domain, chat_id, thread_id, session_file, persona_id, persona_snapshot, persona_definition, created_at, updated_at";

const UPSERT_SQL = `
  INSERT INTO session_bindings (${COLUMNS})
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  ON CONFLICT (target_key) DO UPDATE SET
    bot_id = excluded.bot_id,
    channel = excluded.channel,
    tenant_or_domain = excluded.tenant_or_domain,
    chat_id = excluded.chat_id,
    thread_id = excluded.thread_id,
    session_file = excluded.session_file,
    persona_id = excluded.persona_id,
    persona_snapshot = excluded.persona_snapshot,
    persona_definition = excluded.persona_definition,
    updated_at = excluded.updated_at
`;

/** 会话绑定仓储。以 `targetKey` 作为唯一键，重复写入视为更新。 */
export class SessionBindingRepository {
  readonly #db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.#db = db;
  }

  upsert(input: SessionBindingInput): SessionBinding {
    const now = nowIso();

    this.#db
      .prepare(UPSERT_SQL)
      .run(
        input.targetKey,
        input.botId,
        input.channel,
        input.tenantOrDomain,
        input.chatId,
        input.threadId ?? null,
        input.sessionFile,
        input.personaId,
        input.personaSnapshot,
        input.personaDefinition ?? null,
        now,
        now,
      );

    return this.require(input.targetKey);
  }

  findByTargetKey(targetKey: string): SessionBinding | undefined {
    const row = this.#db
      .prepare(`SELECT ${COLUMNS} FROM session_bindings WHERE target_key = ?`)
      .get(targetKey);

    return row === undefined ? undefined : toSessionBinding(row);
  }

  require(targetKey: string): SessionBinding {
    const binding = this.findByTargetKey(targetKey);

    if (binding === undefined) {
      throw new StateError(`会话绑定不存在：${targetKey}`);
    }

    return binding;
  }

  list(): SessionBinding[] {
    return this.#db
      .prepare(`SELECT ${COLUMNS} FROM session_bindings ORDER BY target_key`)
      .all()
      .map((row: Row) => toSessionBinding(row));
  }

  delete(targetKey: string): boolean {
    const result = this.#db
      .prepare("DELETE FROM session_bindings WHERE target_key = ?")
      .run(targetKey);

    return Number(result.changes) > 0;
  }
}
