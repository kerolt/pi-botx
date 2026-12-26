import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { applyMigrations } from "../../src/core/state/migrations.ts";
import { StateStore } from "../../src/core/state/store.ts";
import { createTempDatabase, removeTempDatabase, type TempDatabase } from "./temp.ts";

let temp: TempDatabase;
let store: StateStore;

beforeEach(async () => {
  temp = await createTempDatabase();
  store = StateStore.open({ path: temp.path });
});

afterEach(async () => {
  store.close();
  await removeTempDatabase(temp);
});

function jobInput(overrides: Record<string, unknown> = {}) {
  return {
    id: "job-1",
    botId: "support-bot",
    channel: "feishu",
    tenantOrDomain: "tenant-1",
    chatId: "oc_chat",
    threadId: "omt_thread",
    creatorId: "ou_admin",
    creatorName: "管理员",
    title: "日报",
    kind: "command" as const,
    command: "echo ok",
    expression: "0 9 * * *",
    timezone: "Asia/Shanghai",
    nextRunAt: "2026-12-11T01:00:00.000Z",
    ...overrides,
  };
}

describe("迁移 7", () => {
  it("旧库打开后自动补上定时任务表", async () => {
    store.close();

    // 把当前库退回到 6，模拟已发布的旧库。
    const legacy = new DatabaseSync(temp.path);

    legacy.exec("DROP TABLE lifecycle_notice_deliveries");
    legacy.exec("DROP TABLE lifecycle_events");
    legacy.exec("DROP INDEX inbound_events_conversation_type");
    legacy.exec("ALTER TABLE inbound_events DROP COLUMN conversation_type");
    legacy.exec("DROP TABLE scheduled_job_runs");
    legacy.exec("DROP TABLE scheduled_jobs");
    legacy.exec("DROP TABLE chat_workspaces");
    legacy.exec(`
      CREATE TABLE target_workspaces (
        target_key TEXT PRIMARY KEY,
        workspace TEXT NOT NULL,
        updated_at TEXT NOT NULL
      ) STRICT
    `);
    legacy.exec("DELETE FROM schema_migrations WHERE version >= 7");
    legacy.close();

    store = StateStore.open({ path: temp.path });

    expect(store.schemaVersion()).toBe(10);
    expect(store.scheduledJobs.list()).toEqual([]);
    expect(store.scheduledJobRuns.listByJob("missing")).toEqual([]);
  });

  it("重复应用迁移保持幂等", async () => {
    store.close();

    const raw = new DatabaseSync(temp.path);
    const version = applyMigrations(raw);

    raw.close();
    store = StateStore.open({ path: temp.path });

    expect(version).toBe(10);
    expect(store.schemaVersion()).toBe(10);
  });
});

describe("定时任务仓储", () => {
  it("保存任务定义与调度字段", () => {
    const job = store.scheduledJobs.insert(jobInput());

    expect(job.threadId).toBe("omt_thread");
    expect(job.kind).toBe("command");
    expect(job.status).toBe("active");
    expect(job.failureCount).toBe(0);
    expect(job.creatorId).toBe("ou_admin");
    expect(job.delivery).toBe("markdown");
  });

  it("保存与修改投递形式", () => {
    const job = store.scheduledJobs.insert(jobInput({ delivery: "card" }));

    expect(job.delivery).toBe("card");

    const updated = store.scheduledJobs.update(job.id, { delivery: "markdown" });

    expect(updated.delivery).toBe("markdown");
  });

  it("按状态筛选并统计。", () => {
    store.scheduledJobs.insert(jobInput());
    store.scheduledJobs.insert(jobInput({ id: "job-2", status: "paused" }));
    store.scheduledJobs.insert(jobInput({ id: "job-3", status: "done" }));

    expect(store.scheduledJobs.list({ status: "paused" }).map((job) => job.id)).toEqual(["job-2"]);
    expect(store.scheduledJobs.countOpenByBot("support-bot")).toBe(2);
    expect(store.scheduledJobs.counts()).toEqual({ active: 1, paused: 1, done: 1, running: 0 });
  });

  it("到期任务按调度位置排序", () => {
    store.scheduledJobs.insert(jobInput({ id: "later", nextRunAt: "2026-12-10T02:00:00.000Z" }));
    store.scheduledJobs.insert(jobInput({ id: "earlier", nextRunAt: "2026-12-10T01:00:00.000Z" }));

    expect(store.scheduledJobs.listDue("2026-12-10T03:00:00.000Z").map((job) => job.id)).toEqual([
      "earlier",
      "later",
    ]);
    expect(store.scheduledJobs.earliestNextRunAt()).toBe("2026-12-10T01:00:00.000Z");
  });
});

describe("运行记录仓储", () => {
  it("(job_id, occurrence_at) 唯一，同一轮次只能领取一次", () => {
    const job = store.scheduledJobs.insert(jobInput());
    const input = {
      id: "run-1",
      jobId: job.id,
      occurrenceAt: "2026-12-10T01:00:00.000Z",
      state: "running" as const,
      startedAt: "2026-12-10T01:00:00.000Z",
    };

    expect(store.scheduledJobRuns.claim(input)).toMatchObject({ id: "run-1", state: "running" });
    expect(store.scheduledJobRuns.claim({ ...input, id: "run-2" })).toBeUndefined();
    expect(store.scheduledJobRuns.listByJob(job.id)).toHaveLength(1);
  });

  it("删除任务级联删除运行记录", () => {
    const job = store.scheduledJobs.insert(jobInput());

    store.scheduledJobRuns.insert({
      id: "run-1",
      jobId: job.id,
      occurrenceAt: "2026-12-10T01:00:00.000Z",
      state: "missed",
    });

    store.scheduledJobs.delete(job.id);

    expect(store.scheduledJobRuns.listByJob(job.id)).toEqual([]);
  });

  it("重启恢复只把 running 标记为 unknown", () => {
    const job = store.scheduledJobs.insert(jobInput());

    store.scheduledJobRuns.insert({
      id: "run-1",
      jobId: job.id,
      occurrenceAt: "2026-12-10T01:00:00.000Z",
      state: "running",
      startedAt: "2026-12-10T01:00:00.000Z",
    });
    store.scheduledJobRuns.insert({
      id: "run-2",
      jobId: job.id,
      occurrenceAt: "2026-12-10T02:00:00.000Z",
      state: "succeeded",
    });

    expect(store.scheduledJobRuns.recoverInterrupted("进程重启")).toBe(1);
    expect(store.scheduledJobRuns.require("run-1").state).toBe("unknown");
    expect(store.scheduledJobRuns.require("run-1").error).toBe("进程重启");
    expect(store.scheduledJobRuns.require("run-2").state).toBe("succeeded");
  });

  it("终态只能写入一次", () => {
    const job = store.scheduledJobs.insert(jobInput());

    store.scheduledJobRuns.insert({
      id: "run-1",
      jobId: job.id,
      occurrenceAt: "2026-12-10T01:00:00.000Z",
      state: "running",
    });
    store.scheduledJobRuns.finish("run-1", "succeeded", { messageId: "om_1" });

    expect(() => store.scheduledJobRuns.finish("run-1", "failed")).toThrow("运行记录已结束");
  });
});
