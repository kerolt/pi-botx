import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { InboundMessage } from "../../src/core/contracts/message.ts";
import { deliveryTargetKey } from "../../src/core/contracts/target.ts";
import type { CreateJobInput } from "../../src/core/jobs/service.ts";
import {
  createJobsTestEnv,
  JOB_ADMIN,
  JOB_CHAT,
  JOB_THREAD,
  JOB_USER,
  type JobsTestEnv,
} from "./harness.ts";

let env: JobsTestEnv;

beforeEach(async () => {
  env = await createJobsTestEnv();
});

afterEach(async () => {
  await env.cleanup();
});

function baseInput(): CreateJobInput {
  return {
    botId: env.bot.id,
    tenantOrDomain: "tenant-jobs",
    chatId: JOB_CHAT,
    threadId: JOB_THREAD,
    creatorId: JOB_ADMIN,
    creatorName: "管理员",
    title: "日报",
    kind: "command",
    command: "echo ok",
    expression: "*/5 * * * *",
  };
}

function createCommandJob(overrides: Partial<CreateJobInput> = {}) {
  return env.service.create({ ...baseInput(), ...overrides });
}

describe("定时任务创建校验", () => {
  it("保存投递目标、默认时区与调度位置", () => {
    const job = createCommandJob();

    expect(job.channel).toBe("feishu");
    expect(job.threadId).toBe(JOB_THREAD);
    expect(job.timezone).toBe("UTC");
    expect(job.status).toBe("active");
    expect(job.nextRunAt).toBe("2026-12-10T00:05:00.000Z");
  });

  it("投递形式默认 markdown，可以改成卡片", () => {
    const job = createCommandJob();

    expect(job.delivery).toBe("markdown");

    const card = env.service.update(job.id, { delivery: "card" });

    expect(card.delivery).toBe("card");
  });

  it("agent 任务缺少 prompt 时拒绝", () => {
    expect(() => env.service.create({ ...baseInput(), kind: "agent" })).toThrow(
      "agent 任务需要非空的 prompt",
    );
  });

  it("command 任务缺少命令时拒绝", () => {
    const { command: _command, ...withoutCommand } = baseInput();

    expect(() => env.service.create(withoutCommand)).toThrow("command 任务需要非空的 command");
  });

  it("过去的一次性时间点被拒绝", () => {
    expect(() => createCommandJob({ expression: "2026-12-09T00:00:00Z" })).toThrow(
      "一次性时间点必须晚于当前时间",
    );
  });

  it("每个 Bot 的任务数量受上限限制", async () => {
    await env.cleanup();
    env = await createJobsTestEnv({ config: { maxJobsPerBot: 1 } });
    createCommandJob();

    expect(() => createCommandJob({ title: "第二个" })).toThrow("任务数量已达上限 1");
  });

  it("最小触发间隔由配置约束", () => {
    expect(() => createCommandJob({ expression: "* * * * *" })).toThrow("小于最小间隔 5 分钟");
  });
});

describe("定时任务修改与停用", () => {
  it("修改日程后按当前时间重算调度位置", () => {
    const job = createCommandJob();
    env.now.value = new Date("2026-12-10T00:30:00.000Z");

    const updated = env.service.update(job.id, { expression: "*/10 * * * *" });

    expect(updated.nextRunAt).toBe("2026-12-10T00:40:00.000Z");
  });

  it("暂停清空调度位置，恢复按当前时间重算", () => {
    const job = createCommandJob();
    const paused = env.service.pause(job.id);

    expect(paused.status).toBe("paused");
    expect(paused.nextRunAt).toBeUndefined();
    expect(paused.failureCount).toBe(0);

    env.now.value = new Date("2026-12-10T00:07:00.000Z");
    env.state.scheduledJobs.recordRun(job.id, {
      failureCount: 5,
      nextRunAt: null,
      lastRunAt: "2026-12-10T00:06:00.000Z",
      status: "paused",
    });
    const resumed = env.service.resume(job.id);

    expect(resumed.status).toBe("active");
    expect(resumed.failureCount).toBe(0);
    expect(resumed.nextRunAt).toBe("2026-12-10T00:10:00.000Z");
  });

  it("删除任务级联删除运行记录", () => {
    const job = createCommandJob();
    env.state.scheduledJobRuns.insert({
      id: "run-1",
      jobId: job.id,
      occurrenceAt: "2026-12-10T00:00:00.000Z",
      state: "missed",
      error: "迟到",
    });

    env.service.remove(job.id);

    expect(env.state.scheduledJobs.find(job.id)).toBeUndefined();
    expect(env.state.scheduledJobRuns.listByJob(job.id)).toEqual([]);
  });

  it("已完成的一次性任务不能恢复", () => {
    const job = createCommandJob({ expression: "2026-12-10T02:00:00Z" });

    env.state.scheduledJobs.update(job.id, { status: "done", nextRunAt: null });

    expect(() => env.service.resume(job.id)).toThrow("已完成的任务不能恢复");
  });

  it("任务的增删改都通知调度器重算定时器", () => {
    let changes = 0;
    env.service.setChangeHook(() => {
      changes += 1;
    });

    const job = createCommandJob();
    expect(changes).toBe(1);

    env.service.update(job.id, { title: "新的日报" });
    expect(changes).toBe(2);

    env.service.pause(job.id);
    expect(changes).toBe(3);

    env.service.resume(job.id);
    expect(changes).toBe(4);

    env.service.remove(job.id);
    expect(changes).toBe(5);
  });
});

describe("聊天内权限", () => {
  it("只有管理员可以修改，访问策略内用户只读", () => {
    const job = createCommandJob();

    expect(() => env.service.assertCanModify(env.bot, JOB_USER)).toThrow(
      "只有 Bot 管理员可以创建、修改或停用定时任务",
    );
    expect(() => env.service.assertCanList(env.bot, JOB_USER)).not.toThrow();
    expect(() => env.service.assertCanModify(env.bot, JOB_ADMIN)).not.toThrow();
    expect(() => env.service.assertCanList(env.bot, "ou_stranger")).toThrow(
      "当前用户没有查看定时任务的权限",
    );
    expect(job.creatorId).toBe(JOB_ADMIN);
  });

  it("从正在运行的聊天回合解析发送者与目标", () => {
    const job = createCommandJob();
    const message: InboundMessage = {
      eventId: "evt-job-1",
      target: {
        botId: env.bot.id,
        channel: "feishu",
        tenantOrDomain: "tenant-jobs",
        chatId: JOB_CHAT,
        threadId: JOB_THREAD,
      },
      conversation: { type: "topic" },
      sender: { id: JOB_ADMIN, isBot: false },
      blocks: [{ kind: "text", text: "创建任务" }],
      mentions: [],
      trigger: { kind: "direct" },
      receivedAt: "2026-12-10T00:00:00.000Z",
    };
    const targetKey = deliveryTargetKey(message.target);

    env.state.transaction(() => {
      env.state.inboundEvents.insert({
        botId: env.bot.id,
        eventId: message.eventId,
        targetKey,
        receivedAt: message.receivedAt,
      });
      env.state.turns.enqueue({
        id: "turn-job-1",
        botId: env.bot.id,
        eventId: message.eventId,
        targetKey,
        payloadJson: JSON.stringify(message),
      });
    });
    env.state.turns.claimNext(targetKey);

    const actor = env.service.resolveChatActor(targetKey);

    expect(actor.sender.id).toBe(JOB_ADMIN);
    expect(actor.target.chatId).toBe(JOB_CHAT);
    expect(env.service.listForTarget(targetKey).map((entry) => entry.id)).toEqual([job.id]);
  });
});
