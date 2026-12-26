import type { DatabaseSync } from "node:sqlite";
import { StateError } from "./errors.ts";
import { nowIso } from "./time.ts";

export interface Migration {
  version: number;
  name: string;
  statements: readonly string[];
}

const MIGRATIONS_TABLE_SQL = `
  CREATE TABLE IF NOT EXISTS schema_migrations (
    version INTEGER PRIMARY KEY,
    name TEXT NOT NULL,
    applied_at TEXT NOT NULL
  ) STRICT
`;

/** 版本化迁移。只允许追加新版本，不修改已经发布的迁移。 */
export const MIGRATIONS: readonly Migration[] = [
  {
    version: 1,
    name: "initial_state",
    statements: [
      `
        CREATE TABLE session_bindings (
          target_key TEXT PRIMARY KEY,
          bot_id TEXT NOT NULL,
          channel TEXT NOT NULL,
          tenant_or_domain TEXT NOT NULL,
          chat_id TEXT NOT NULL,
          thread_id TEXT,
          session_file TEXT NOT NULL,
          persona_id TEXT NOT NULL,
          persona_snapshot TEXT NOT NULL,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        ) STRICT
      `,
      `
        CREATE INDEX session_bindings_bot_chat
          ON session_bindings (bot_id, chat_id)
      `,
      `
        CREATE TABLE inbound_events (
          bot_id TEXT NOT NULL,
          event_id TEXT NOT NULL,
          target_key TEXT NOT NULL,
          received_at TEXT NOT NULL,
          PRIMARY KEY (bot_id, event_id)
        ) STRICT
      `,
      `
        CREATE INDEX inbound_events_target
          ON inbound_events (target_key, received_at)
      `,
      `
        CREATE TABLE turns (
          id TEXT PRIMARY KEY,
          bot_id TEXT NOT NULL,
          event_id TEXT NOT NULL,
          target_key TEXT NOT NULL,
          state TEXT NOT NULL CHECK (
            state IN ('queued', 'running', 'succeeded', 'failed', 'unknown', 'cancelled')
          ),
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          started_at TEXT,
          finished_at TEXT,
          error TEXT,
          FOREIGN KEY (bot_id, event_id) REFERENCES inbound_events (bot_id, event_id)
        ) STRICT
      `,
      `
        CREATE INDEX turns_target_state
          ON turns (target_key, state, created_at)
      `,
      `
        CREATE INDEX turns_state_created
          ON turns (state, created_at)
      `,
    ],
  },
  {
    version: 2,
    name: "single_running_turn",
    statements: [
      `
        CREATE UNIQUE INDEX turns_one_running_per_target
          ON turns (target_key)
          WHERE state = 'running'
      `,
    ],
  },
  {
    version: 3,
    name: "gateway_payload_and_persona",
    statements: [
      "ALTER TABLE turns ADD COLUMN payload_json TEXT",
      "ALTER TABLE session_bindings ADD COLUMN persona_definition TEXT",
    ],
  },
  {
    version: 4,
    name: "delivery_receipts",
    statements: [
      `
        CREATE TABLE delivery_receipts (
          id TEXT PRIMARY KEY,
          turn_id TEXT NOT NULL,
          target_key TEXT NOT NULL,
          bot_id TEXT NOT NULL,
          channel TEXT NOT NULL,
          status TEXT NOT NULL CHECK (status IN ('delivered', 'failed', 'unknown')),
          platform_message_id TEXT,
          error TEXT,
          created_at TEXT NOT NULL,
          FOREIGN KEY (turn_id) REFERENCES turns (id)
        ) STRICT
      `,
      `
        CREATE INDEX delivery_receipts_turn
          ON delivery_receipts (turn_id, created_at)
      `,
    ],
  },
  {
    version: 5,
    name: "interactions",
    statements: [
      `
        CREATE TABLE interactions (
          request_id TEXT PRIMARY KEY,
          bot_id TEXT NOT NULL,
          target_key TEXT NOT NULL,
          turn_id TEXT,
          conversation_type TEXT,
          request_json TEXT NOT NULL,
          state TEXT NOT NULL CHECK (state IN ('pending', 'answered', 'cancelled', 'expired')),
          created_at TEXT NOT NULL,
          settled_at TEXT,
          answer_json TEXT
        ) STRICT
      `,
      `
        CREATE INDEX interactions_target_state
          ON interactions (target_key, state, created_at)
      `,
    ],
  },
  {
    version: 6,
    name: "target_workspaces",
    statements: [
      `
        CREATE TABLE target_workspaces (
          target_key TEXT PRIMARY KEY,
          workspace TEXT NOT NULL,
          updated_at TEXT NOT NULL
        ) STRICT
      `,
    ],
  },
  {
    version: 7,
    name: "scheduled_jobs",
    statements: [
      `
        CREATE TABLE scheduled_jobs (
          id TEXT PRIMARY KEY,
          bot_id TEXT NOT NULL,
          channel TEXT NOT NULL,
          tenant_or_domain TEXT NOT NULL,
          chat_id TEXT NOT NULL,
          thread_id TEXT,
          creator_id TEXT NOT NULL,
          creator_name TEXT NOT NULL,
          title TEXT NOT NULL,
          kind TEXT NOT NULL CHECK (kind IN ('agent', 'command')),
          prompt TEXT,
          command TEXT,
          model TEXT,
          expression TEXT NOT NULL,
          timezone TEXT NOT NULL,
          catch_up_minutes INTEGER,
          status TEXT NOT NULL CHECK (status IN ('active', 'paused', 'done')),
          failure_count INTEGER NOT NULL DEFAULT 0,
          next_run_at TEXT,
          last_run_at TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        ) STRICT
      `,
      `
        CREATE INDEX scheduled_jobs_due
          ON scheduled_jobs (status, next_run_at)
      `,
      `
        CREATE INDEX scheduled_jobs_bot
          ON scheduled_jobs (bot_id, status)
      `,
      `
        CREATE TABLE scheduled_job_runs (
          id TEXT PRIMARY KEY,
          job_id TEXT NOT NULL,
          occurrence_at TEXT NOT NULL,
          state TEXT NOT NULL CHECK (
            state IN ('missed', 'skipped', 'running', 'succeeded', 'failed', 'unknown', 'cancelled')
          ),
          session_file TEXT,
          message_id TEXT,
          error TEXT,
          started_at TEXT,
          finished_at TEXT,
          UNIQUE (job_id, occurrence_at),
          FOREIGN KEY (job_id) REFERENCES scheduled_jobs (id) ON DELETE CASCADE
        ) STRICT
      `,
      `
        CREATE INDEX scheduled_job_runs_job
          ON scheduled_job_runs (job_id, occurrence_at)
      `,
    ],
  },
  {
    version: 8,
    name: "scheduled_job_delivery",
    statements: [
      `
        ALTER TABLE scheduled_jobs
          ADD COLUMN delivery TEXT NOT NULL DEFAULT 'markdown'
          CHECK (delivery IN ('markdown', 'card'))
      `,
    ],
  },
  {
    version: 9,
    name: "chat_workspaces",
    statements: [
      `
        CREATE TABLE chat_workspaces (
          chat_key TEXT PRIMARY KEY,
          workspace TEXT NOT NULL,
          updated_at TEXT NOT NULL
        ) STRICT
      `,
      `
        INSERT INTO chat_workspaces (chat_key, workspace, updated_at)
          SELECT target_key, workspace, updated_at FROM target_workspaces
          WHERE substr(target_key, -1) = char(1)
      `,
      `
        DROP TABLE target_workspaces
      `,
    ],
  },
  {
    version: 10,
    name: "lifecycle_notices",
    statements: [
      `
        ALTER TABLE inbound_events
          ADD COLUMN conversation_type TEXT
          CHECK (conversation_type IS NULL OR conversation_type IN ('direct', 'group', 'topic'))
      `,
      `
        UPDATE inbound_events
        SET conversation_type = (
          SELECT json_extract(t.payload_json, '$.conversation.type')
          FROM turns t
          WHERE t.bot_id = inbound_events.bot_id
            AND t.event_id = inbound_events.event_id
            AND t.payload_json IS NOT NULL
            AND json_valid(t.payload_json)
            AND json_extract(t.payload_json, '$.conversation.type') IN ('direct', 'group', 'topic')
          LIMIT 1
        )
        WHERE conversation_type IS NULL
      `,
      `
        UPDATE inbound_events
        SET conversation_type = (
          SELECT i.conversation_type
          FROM interactions i
          WHERE i.target_key = inbound_events.target_key
            AND i.conversation_type IN ('direct', 'group', 'topic')
          LIMIT 1
        )
        WHERE conversation_type IS NULL
      `,
      `
        CREATE INDEX inbound_events_conversation_type
          ON inbound_events (conversation_type, bot_id, target_key)
      `,
      `
        CREATE TABLE lifecycle_events (
          id TEXT PRIMARY KEY,
          kind TEXT NOT NULL CHECK (kind IN ('exit', 'start')),
          reason TEXT NOT NULL,
          service_result TEXT,
          exit_code TEXT,
          exit_status TEXT,
          invocation_id TEXT,
          occurred_at TEXT NOT NULL,
          decision TEXT NOT NULL CHECK (
            decision IN (
              'sent',
              'disabled',
              'suppressed_duplicate',
              'suppressed_cooldown',
              'no_targets',
              'no_capable_channel',
              'send_failed'
            )
          ),
          target_count INTEGER NOT NULL DEFAULT 0,
          delivered_count INTEGER NOT NULL DEFAULT 0,
          failed_count INTEGER NOT NULL DEFAULT 0,
          unknown_count INTEGER NOT NULL DEFAULT 0,
          detail TEXT
        ) STRICT
      `,
      `
        CREATE INDEX lifecycle_events_occurred
          ON lifecycle_events (occurred_at DESC)
      `,
      `
        CREATE INDEX lifecycle_events_invocation_kind
          ON lifecycle_events (invocation_id, kind)
          WHERE invocation_id IS NOT NULL
      `,
      `
        CREATE TABLE lifecycle_notice_deliveries (
          id TEXT PRIMARY KEY,
          event_id TEXT NOT NULL,
          bot_id TEXT NOT NULL,
          channel TEXT NOT NULL,
          target_key TEXT NOT NULL,
          status TEXT NOT NULL CHECK (status IN ('delivered', 'failed', 'unknown', 'skipped')),
          platform_message_id TEXT,
          error TEXT,
          created_at TEXT NOT NULL,
          FOREIGN KEY (event_id) REFERENCES lifecycle_events (id) ON DELETE CASCADE
        ) STRICT
      `,
      `
        CREATE INDEX lifecycle_notice_deliveries_event
          ON lifecycle_notice_deliveries (event_id)
      `,
    ],
  },
];

export const LATEST_SCHEMA_VERSION = MIGRATIONS.reduce(
  (latest, migration) => Math.max(latest, migration.version),
  0,
);

/**
 * 依次执行尚未应用的迁移。每个迁移在独立事务中执行并记录版本，
 * 重复调用不会重复执行。数据库版本不兼容时直接拒绝打开。
 */
export function applyMigrations(db: DatabaseSync): number {
  assertMigrationOrder();
  db.exec(MIGRATIONS_TABLE_SQL);

  const appliedVersions = db
    .prepare("SELECT version FROM schema_migrations ORDER BY version")
    .all()
    .map((row) => Number(row.version));

  assertCompatibleVersions(appliedVersions);

  const applied = new Set(appliedVersions);
  const record = db.prepare(
    "INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)",
  );

  for (const migration of MIGRATIONS) {
    if (applied.has(migration.version)) {
      continue;
    }

    db.exec("BEGIN IMMEDIATE");
    try {
      for (const statement of migration.statements) {
        db.exec(statement);
      }
      record.run(migration.version, migration.name, nowIso());
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }

  return currentSchemaVersion(db);
}

/** 当前已应用的最大迁移版本，未初始化时返回 0。 */
export function currentSchemaVersion(db: DatabaseSync): number {
  const row = db.prepare("SELECT MAX(version) AS version FROM schema_migrations").get();
  const version = row?.version;

  return typeof version === "number" ? version : 0;
}

function assertMigrationOrder(): void {
  let previous = 0;

  for (const migration of MIGRATIONS) {
    if (migration.version !== previous + 1) {
      throw new StateError(
        `迁移版本必须从 1 开始连续递增，出现 ${migration.version}（前一个为 ${previous}）`,
      );
    }
    previous = migration.version;
  }
}

/**
 * 校验数据库中已记录的版本。未知版本、高于程序支持的版本
 * 和不连续的已应用版本都直接拒绝，避免在新程序上误用旧库或反之。
 */
function assertCompatibleVersions(appliedVersions: readonly number[]): void {
  const known = new Set(MIGRATIONS.map((migration) => migration.version));
  const databaseVersion = appliedVersions.reduce((latest, version) => Math.max(latest, version), 0);

  for (const version of appliedVersions) {
    if (known.has(version)) {
      continue;
    }

    if (version > LATEST_SCHEMA_VERSION) {
      throw new StateError(
        `状态库版本 ${databaseVersion} 高于程序支持版本 ${LATEST_SCHEMA_VERSION}，请升级 pimo`,
      );
    }

    throw incompatibleVersionError(`状态库包含未知迁移版本 ${version}`, databaseVersion);
  }

  for (const [index, version] of appliedVersions.entries()) {
    const expected = index + 1;

    if (version !== expected) {
      throw incompatibleVersionError(`状态库迁移版本不连续，缺少版本 ${expected}`, databaseVersion);
    }
  }
}

function incompatibleVersionError(detail: string, databaseVersion: number): StateError {
  return new StateError(
    `${detail}（数据库版本 ${databaseVersion}，程序支持版本 ${LATEST_SCHEMA_VERSION}）`,
  );
}
