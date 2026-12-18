import type { DatabaseSync } from "node:sqlite";
import { StateError } from "./errors.ts";
import { type Row, readString, toScheduledJob, toScheduledJobRun } from "./rows.ts";
import { nowIso } from "./time.ts";
import type {
  JobCounts,
  JobRunFinalState,
  JobRunState,
  ScheduledJob,
  ScheduledJobInput,
  ScheduledJobPatch,
  ScheduledJobRun,
  ScheduledJobRunInput,
} from "./types.ts";

const JOB_COLUMNS =
  "id, bot_id, channel, tenant_or_domain, chat_id, thread_id, creator_id, creator_name, title, kind, prompt, command, model, expression, timezone, catch_up_minutes, delivery, status, failure_count, next_run_at, last_run_at, created_at, updated_at";

const RUN_COLUMNS =
  "id, job_id, occurrence_at, state, session_file, message_id, error, started_at, finished_at";

/** 定时任务定义仓储。任务只存在于状态库，删除时级联删除运行记录。 */
export class ScheduledJobRepository {
  readonly #db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.#db = db;
  }

  insert(input: ScheduledJobInput): ScheduledJob {
    const now = nowIso();

    this.#db
      .prepare(
        `
          INSERT INTO scheduled_jobs (${JOB_COLUMNS})
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, NULL, ?, ?)
        `,
      )
      .run(
        input.id,
        input.botId,
        input.channel,
        input.tenantOrDomain,
        input.chatId,
        input.threadId ?? null,
        input.creatorId,
        input.creatorName,
        input.title,
        input.kind,
        input.prompt ?? null,
        input.command ?? null,
        input.model ?? null,
        input.expression,
        input.timezone,
        input.catchUpMinutes ?? null,
        input.delivery ?? "markdown",
        input.status ?? "active",
        input.nextRunAt ?? null,
        now,
        now,
      );

    return this.require(input.id);
  }

  find(id: string): ScheduledJob | undefined {
    const row = this.#db.prepare(`SELECT ${JOB_COLUMNS} FROM scheduled_jobs WHERE id = ?`).get(id);

    return row === undefined ? undefined : toScheduledJob(row);
  }

  require(id: string): ScheduledJob {
    const job = this.find(id);

    if (job === undefined) {
      throw new StateError(`定时任务不存在：${id}`);
    }

    return job;
  }

  list(options: { botId?: string; status?: ScheduledJob["status"] } = {}): ScheduledJob[] {
    const clauses: string[] = [];
    const values: string[] = [];

    if (options.botId !== undefined) {
      clauses.push("bot_id = ?");
      values.push(options.botId);
    }

    if (options.status !== undefined) {
      clauses.push("status = ?");
      values.push(options.status);
    }

    const where = clauses.length === 0 ? "" : `WHERE ${clauses.join(" AND ")}`;

    return this.#db
      .prepare(`SELECT ${JOB_COLUMNS} FROM scheduled_jobs ${where} ORDER BY created_at DESC, id`)
      .all(...values)
      .map((row: Row) => toScheduledJob(row));
  }

  /** 尚未结束的任务数量，用于每个 Bot 的任务上限。 */
  countOpenByBot(botId: string): number {
    const row = this.#db
      .prepare("SELECT COUNT(*) AS count FROM scheduled_jobs WHERE bot_id = ? AND status != 'done'")
      .get(botId);

    return Number(row?.count ?? 0);
  }

  /** 一次写入除计数与时间戳之外的全部字段。 */
  update(id: string, patch: ScheduledJobPatch): ScheduledJob {
    const existing = this.require(id);
    const now = nowIso();
    const model = patch.model === undefined ? existing.model : (patch.model ?? undefined);
    const catchUpMinutes =
      patch.catchUpMinutes === undefined
        ? existing.catchUpMinutes
        : (patch.catchUpMinutes ?? undefined);
    const nextRunAt =
      patch.nextRunAt === undefined ? existing.nextRunAt : (patch.nextRunAt ?? undefined);

    this.#db
      .prepare(
        `
          UPDATE scheduled_jobs SET
            title = ?,
            prompt = ?,
            command = ?,
            model = ?,
            expression = ?,
            timezone = ?,
            catch_up_minutes = ?,
            delivery = ?,
            status = ?,
            next_run_at = ?,
            failure_count = ?,
            updated_at = ?
          WHERE id = ?
        `,
      )
      .run(
        patch.title ?? existing.title,
        patch.prompt ?? existing.prompt ?? null,
        patch.command ?? existing.command ?? null,
        model ?? null,
        patch.expression ?? existing.expression,
        patch.timezone ?? existing.timezone,
        catchUpMinutes ?? null,
        patch.delivery ?? existing.delivery,
        patch.status ?? existing.status,
        nextRunAt ?? null,
        patch.failureCount ?? existing.failureCount,
        now,
        id,
      );

    return this.require(id);
  }

  /** 完成一次运行后记录失败次数、调度位置与最近运行时间。 */
  recordRun(
    id: string,
    options: {
      failureCount: number;
      nextRunAt: string | null;
      lastRunAt: string;
      status?: ScheduledJob["status"];
    },
  ): ScheduledJob {
    const existing = this.require(id);

    this.#db
      .prepare(
        `
          UPDATE scheduled_jobs SET
            failure_count = ?,
            next_run_at = ?,
            last_run_at = ?,
            status = ?,
            updated_at = ?
          WHERE id = ?
        `,
      )
      .run(
        options.failureCount,
        options.nextRunAt,
        options.lastRunAt,
        options.status ?? existing.status,
        nowIso(),
        id,
      );

    return this.require(id);
  }

  delete(id: string): boolean {
    const result = this.#db.prepare("DELETE FROM scheduled_jobs WHERE id = ?").run(id);

    return Number(result.changes) > 0;
  }

  /** 到期任务，按调度位置升序返回。 */
  listDue(at: string): ScheduledJob[] {
    return this.#db
      .prepare(
        `
          SELECT ${JOB_COLUMNS} FROM scheduled_jobs
          WHERE status = 'active' AND next_run_at IS NOT NULL AND next_run_at <= ?
          ORDER BY next_run_at, id
        `,
      )
      .all(at)
      .map((row: Row) => toScheduledJob(row));
  }

  /** 最近的下一次调度位置，没有活动任务时返回 undefined。 */
  earliestNextRunAt(): string | undefined {
    const row = this.#db
      .prepare(
        `
          SELECT MIN(next_run_at) AS next_run_at FROM scheduled_jobs
          WHERE status = 'active' AND next_run_at IS NOT NULL
        `,
      )
      .get();

    const value = row?.next_run_at;

    return typeof value === "string" ? value : undefined;
  }

  counts(): JobCounts {
    const jobs = this.#db
      .prepare("SELECT status, COUNT(*) AS count FROM scheduled_jobs GROUP BY status")
      .all();

    const counts: JobCounts = { active: 0, paused: 0, done: 0, running: 0 };

    for (const row of jobs) {
      const status = readString(row as Row, "status");

      if (status === "active" || status === "paused" || status === "done") {
        counts[status] = Number(row.count);
      }
    }

    const running = this.#db
      .prepare("SELECT COUNT(*) AS count FROM scheduled_job_runs WHERE state = 'running'")
      .get();

    counts.running = Number(running?.count ?? 0);

    return counts;
  }
}

/** 定时任务运行记录仓储。`(job_id, occurrence_at)` 唯一，保证一轮次只被领取一次。 */
export class ScheduledJobRunRepository {
  readonly #db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.#db = db;
  }

  insert(input: ScheduledJobRunInput): ScheduledJobRun {
    this.#db
      .prepare(`INSERT INTO scheduled_job_runs (${RUN_COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(
        input.id,
        input.jobId,
        input.occurrenceAt,
        input.state,
        input.sessionFile ?? null,
        input.messageId ?? null,
        input.error ?? null,
        input.startedAt ?? null,
        input.finishedAt ?? null,
      );

    return this.require(input.id);
  }

  /**
   * 领取一个轮次。唯一约束命中时返回 undefined，重复唤醒与并发调用
   * 因此最多成功一次。
   */
  claim(input: ScheduledJobRunInput): ScheduledJobRun | undefined {
    const result = this.#db
      .prepare(
        `
          INSERT INTO scheduled_job_runs (${RUN_COLUMNS})
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT (job_id, occurrence_at) DO NOTHING
        `,
      )
      .run(
        input.id,
        input.jobId,
        input.occurrenceAt,
        input.state,
        input.sessionFile ?? null,
        input.messageId ?? null,
        input.error ?? null,
        input.startedAt ?? null,
        input.finishedAt ?? null,
      );

    return Number(result.changes) === 1 ? this.require(input.id) : undefined;
  }

  attachSessionFile(id: string, sessionFile: string): void {
    this.#db
      .prepare("UPDATE scheduled_job_runs SET session_file = ? WHERE id = ?")
      .run(sessionFile, id);
  }

  /** 写入终态。重复写入被拒绝，避免两个执行器覆盖同一轮次。 */
  finish(
    id: string,
    state: JobRunFinalState,
    options: { messageId?: string; error?: string; finishedAt?: string } = {},
  ): ScheduledJobRun {
    const finishedAt = options.finishedAt ?? nowIso();
    const result = this.#db
      .prepare(
        `
          UPDATE scheduled_job_runs SET
            state = ?,
            message_id = COALESCE(?, message_id),
            error = COALESCE(?, error),
            finished_at = ?
          WHERE id = ? AND state = 'running'
        `,
      )
      .run(state, options.messageId ?? null, options.error ?? null, finishedAt, id);

    if (Number(result.changes) !== 1) {
      throw new StateError(`运行记录已结束或不存在：${id}`);
    }

    return this.require(id);
  }

  find(id: string): ScheduledJobRun | undefined {
    const row = this.#db
      .prepare(`SELECT ${RUN_COLUMNS} FROM scheduled_job_runs WHERE id = ?`)
      .get(id);

    return row === undefined ? undefined : toScheduledJobRun(row);
  }

  require(id: string): ScheduledJobRun {
    const run = this.find(id);

    if (run === undefined) {
      throw new StateError(`运行记录不存在：${id}`);
    }

    return run;
  }

  listByJob(jobId: string, limit = 50): ScheduledJobRun[] {
    return this.#db
      .prepare(
        `
          SELECT ${RUN_COLUMNS} FROM scheduled_job_runs
          WHERE job_id = ?
          ORDER BY occurrence_at DESC, id
          LIMIT ?
        `,
      )
      .all(jobId, limit)
      .map((row: Row) => toScheduledJobRun(row));
  }

  latest(jobId: string): ScheduledJobRun | undefined {
    const row = this.#db
      .prepare(
        `
          SELECT ${RUN_COLUMNS} FROM scheduled_job_runs
          WHERE job_id = ?
          ORDER BY occurrence_at DESC, id
          LIMIT 1
        `,
      )
      .get(jobId);

    return row === undefined ? undefined : toScheduledJobRun(row);
  }

  findRunning(jobId: string): ScheduledJobRun | undefined {
    const row = this.#db
      .prepare(
        `SELECT ${RUN_COLUMNS} FROM scheduled_job_runs WHERE job_id = ? AND state = 'running' LIMIT 1`,
      )
      .get(jobId);

    return row === undefined ? undefined : toScheduledJobRun(row);
  }

  countByState(state: JobRunState): number {
    const row = this.#db
      .prepare("SELECT COUNT(*) AS count FROM scheduled_job_runs WHERE state = ?")
      .get(state);

    return Number(row?.count ?? 0);
  }

  /** 重启恢复：遗留的运行中记录结果无法确认，标记为 `unknown`。 */
  recoverInterrupted(error: string): number {
    const result = this.#db
      .prepare(
        `
          UPDATE scheduled_job_runs
          SET state = 'unknown',
              error = COALESCE(error, ?),
              finished_at = COALESCE(finished_at, ?)
          WHERE state = 'running'
        `,
      )
      .run(error, nowIso());

    return Number(result.changes);
  }
}
