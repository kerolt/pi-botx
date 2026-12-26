import type { DatabaseSync, SQLOutputValue } from "node:sqlite";
import { type OpenStateDatabaseOptions, openStateDatabase } from "./database.ts";
import { DeliveryReceiptRepository } from "./delivery-receipts.ts";
import { StateError } from "./errors.ts";
import { InboundEventRepository } from "./inbound-events.ts";
import { InteractionRepository } from "./interactions.ts";
import { LifecycleEventRepository } from "./lifecycle-events.ts";
import { currentSchemaVersion } from "./migrations.ts";
import { ScheduledJobRepository, ScheduledJobRunRepository } from "./scheduled-jobs.ts";
import { SessionBindingRepository } from "./session-bindings.ts";
import { TurnRepository } from "./turns.ts";
import type { RecoveryReport, StateDatabaseInfo } from "./types.ts";
import { WorkspaceRepository } from "./workspaces.ts";

const PRAGMA_NAMES = ["journal_mode", "foreign_keys", "busy_timeout"] as const;

type PragmaName = (typeof PRAGMA_NAMES)[number];

export type StateStoreOptions = OpenStateDatabaseOptions;

/**
 * SQLite 状态库。保存运行状态与人格快照，
 * 普通配置和人格文件仍然是权威来源。
 */
export class StateStore {
  readonly bindings: SessionBindingRepository;
  readonly inboundEvents: InboundEventRepository;
  readonly turns: TurnRepository;
  readonly deliveryReceipts: DeliveryReceiptRepository;
  readonly interactions: InteractionRepository;
  readonly workspaces: WorkspaceRepository;
  readonly scheduledJobs: ScheduledJobRepository;
  readonly scheduledJobRuns: ScheduledJobRunRepository;
  readonly lifecycleEvents: LifecycleEventRepository;
  readonly #db: DatabaseSync;

  private constructor(db: DatabaseSync) {
    this.#db = db;
    this.bindings = new SessionBindingRepository(db);
    this.inboundEvents = new InboundEventRepository(db);
    this.turns = new TurnRepository(db);
    this.deliveryReceipts = new DeliveryReceiptRepository(db);
    this.interactions = new InteractionRepository(db);
    this.workspaces = new WorkspaceRepository(db);
    this.scheduledJobs = new ScheduledJobRepository(db);
    this.scheduledJobRuns = new ScheduledJobRunRepository(db);
    this.lifecycleEvents = new LifecycleEventRepository(db);
  }

  /** 打开状态库并执行版本化迁移。 */
  static open(options: StateStoreOptions): StateStore {
    return new StateStore(openStateDatabase(options));
  }

  schemaVersion(): number {
    return currentSchemaVersion(this.#db);
  }

  /** 在一个写事务内执行多项操作，失败时全部回滚。 */
  transaction<T>(work: () => T): T {
    this.#db.exec("BEGIN IMMEDIATE");
    try {
      const result = work();
      this.#db.exec("COMMIT");
      return result;
    } catch (error) {
      this.#db.exec("ROLLBACK");
      throw error;
    }
  }

  /**
   * 启动恢复：排队任务保留，运行中的任务标记为 `unknown`，
   * 遗留的等待中交互请求一律取消。
   * 返回排队数量与标记数量，供状态输出使用。
   */
  recoverAfterRestart(): RecoveryReport {
    const markedUnknown = this.turns.recoverInterruptedTurns();
    const queuedTurns = this.turns.countByState("queued");
    const cancelledInteractions = this.interactions.recoverPending();

    return { markedUnknown, queuedTurns, cancelledInteractions };
  }

  info(): StateDatabaseInfo {
    return {
      schemaVersion: this.schemaVersion(),
      journalMode: readPragmaString(this.#db, "journal_mode"),
      foreignKeys: readPragmaBoolean(this.#db, "foreign_keys"),
      busyTimeoutMs: readPragmaNumber(this.#db, "busy_timeout"),
    };
  }

  close(): void {
    this.#db.close();
  }
}

function readPragma(db: DatabaseSync, name: PragmaName): SQLOutputValue | undefined {
  if (!(PRAGMA_NAMES as readonly string[]).includes(name)) {
    throw new StateError(`不支持的 PRAGMA：${name}`);
  }

  const row = db.prepare(`PRAGMA ${name}`).get();

  return row === undefined ? undefined : Object.values(row)[0];
}

function readPragmaString(db: DatabaseSync, name: PragmaName): string {
  const value = readPragma(db, name);

  if (typeof value !== "string") {
    throw new StateError(`PRAGMA ${name} 不是文本`);
  }

  return value;
}

function readPragmaNumber(db: DatabaseSync, name: PragmaName): number {
  const value = readPragma(db, name);

  if (typeof value !== "number") {
    throw new StateError(`PRAGMA ${name} 不是数字`);
  }

  return value;
}

function readPragmaBoolean(db: DatabaseSync, name: PragmaName): boolean {
  const value = readPragma(db, name);

  return value === 1 || value === "1";
}
