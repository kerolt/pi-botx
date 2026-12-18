import { readFile, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { DeliveryReceipt } from "../../src/core/contracts/index.ts";
import type { CreateJobInput } from "../../src/core/jobs/service.ts";
import { createJobsTestEnv, JOB_ADMIN, JOB_CHAT, JOB_THREAD, type JobsTestEnv } from "./harness.ts";

let env: JobsTestEnv;

beforeEach(async () => {
  env = await createJobsTestEnv();
});

afterEach(async () => {
  await env.cleanup();
});

function createJob(overrides: Partial<CreateJobInput> = {}) {
  return env.service.create({
    botId: env.bot.id,
    tenantOrDomain: "tenant-jobs",
    chatId: JOB_CHAT,
    threadId: JOB_THREAD,
    creatorId: JOB_ADMIN,
    creatorName: "管理员",
    title: "日报",
    kind: "command",
    command: "printf ok",
    expression: "*/5 * * * *",
    ...overrides,
  });
}

function createAgentJob(overrides: Partial<CreateJobInput> = {}) {
  return env.service.create({
    botId: env.bot.id,
    tenantOrDomain: "tenant-jobs",
    chatId: JOB_CHAT,
    threadId: JOB_THREAD,
    creatorId: JOB_ADMIN,
    creatorName: "管理员",
    title: "日报",
    kind: "agent",
    prompt: "写一段日报",
    expression: "*/5 * * * *",
    ...overrides,
  });
}

function setNextRunAt(jobId: string, iso: string): void {
  env.state.scheduledJobs.update(jobId, { nextRunAt: iso });
}

async function tick(nowIso: string, runner = env.runner): Promise<void> {
  env.now.value = new Date(nowIso);
  runner.start();
  await runner.drain();
}

describe("补跑窗口", () => {
  it("迟到正好等于补跑窗口时执行一次", async () => {
    const job = createJob();
    setNextRunAt(job.id, "2026-12-09T23:45:00.000Z");

    await tick("2026-12-10T00:00:00.000Z");

    const runs = env.state.scheduledJobRuns.listByJob(job.id);

    expect(runs.map((run) => run.state)).toEqual(["succeeded"]);
    expect(env.adapter.sent).toHaveLength(1);
    expect(env.adapter.sent[0]?.blocks).toEqual([{ kind: "text", text: "ok", format: "markdown" }]);
    expect(env.state.scheduledJobs.require(job.id).nextRunAt).toBe("2026-12-10T00:05:00.000Z");
  });

  it("超出补跑窗口时记 missed 并推进到未来", async () => {
    const job = createJob();
    setNextRunAt(job.id, "2026-12-09T23:44:59.000Z");

    await tick("2026-12-10T00:00:00.000Z");

    const runs = env.state.scheduledJobRuns.listByJob(job.id);

    expect(runs.map((run) => run.state)).toEqual(["missed"]);
    expect(runs[0]?.error).toBe("迟到超出补跑窗口");
    expect(env.adapter.sent).toEqual([]);
    expect(env.state.scheduledJobs.require(job.id).nextRunAt).toBe("2026-12-10T00:05:00.000Z");
  });

  it("补跑只执行一次，后续对齐到未来时间点", async () => {
    const job = createJob();
    setNextRunAt(job.id, "2026-12-09T23:50:00.000Z");

    await tick("2026-12-10T00:00:00.000Z");

    const runs = env.state.scheduledJobRuns.listByJob(job.id);

    expect(runs.map((run) => run.state)).toEqual(["succeeded"]);
    expect(env.state.scheduledJobs.require(job.id).nextRunAt).toBe("2026-12-10T00:05:00.000Z");
  });
});

describe("重叠与并发", () => {
  it("同一任务已有运行中的轮次时记 skipped", async () => {
    const job = createJob();
    env.now.value = new Date("2026-12-10T00:00:00.000Z");
    env.runner.start();
    env.state.scheduledJobRuns.insert({
      id: "run-running",
      jobId: job.id,
      occurrenceAt: "2026-12-09T23:55:00.000Z",
      state: "running",
      startedAt: "2026-12-09T23:55:00.000Z",
    });
    setNextRunAt(job.id, "2026-12-09T23:59:00.000Z");

    env.runner.wake();
    await env.runner.drain();

    const runs = env.state.scheduledJobRuns.listByJob(job.id);

    expect(runs.map((run) => [run.state, run.occurrenceAt])).toEqual([
      ["skipped", "2026-12-09T23:59:00.000Z"],
      ["running", "2026-12-09T23:55:00.000Z"],
    ]);
    expect(env.adapter.sent).toEqual([]);
  });

  it("重复唤醒不会重复领取同一轮次", async () => {
    const job = createJob();
    setNextRunAt(job.id, "2026-12-09T23:59:00.000Z");

    env.now.value = new Date("2026-12-10T00:00:00.000Z");
    env.runner.start();
    env.runner.wake();
    env.runner.wake();
    await env.runner.drain();

    expect(env.state.scheduledJobRuns.listByJob(job.id)).toHaveLength(1);
    expect(env.adapter.sent).toHaveLength(1);
  });

  it("上一轮仍在执行时，新的到期轮次记 skipped", async () => {
    await env.cleanup();
    env = await createJobsTestEnv({ config: { minIntervalMinutes: 1 } });
    const job = createJob({
      command: "sleep 1; printf ok",
      expression: "*/1 * * * *",
    });
    setNextRunAt(job.id, "2026-12-09T23:59:00.000Z");
    env.now.value = new Date("2026-12-10T00:00:00.000Z");
    env.runner.start();

    await new Promise((resolve) => setTimeout(resolve, 120));
    expect(env.runner.activeCount).toBe(1);
    setNextRunAt(job.id, "2026-12-10T00:00:00.000Z");
    env.runner.wake();
    await env.runner.drain();

    const runs = env.state.scheduledJobRuns.listByJob(job.id);

    expect(runs.map((run) => [run.state, run.occurrenceAt])).toEqual([
      ["skipped", "2026-12-10T00:00:00.000Z"],
      ["succeeded", "2026-12-09T23:59:00.000Z"],
    ]);
    expect(env.adapter.sent).toHaveLength(1);
  });

  it("跨任务并发受 maxConcurrentRuns 限制", async () => {
    await env.cleanup();
    env = await createJobsTestEnv({ config: { maxConcurrentRuns: 1 } });
    const orderFile = join(env.root, "order.txt");
    const first = createJob({
      title: "任务一",
      command: `printf 'start-1\\n' >> ${orderFile}; sleep 0.2; printf 'end-1\\n' >> ${orderFile}; printf ok-1`,
    });
    const second = createJob({
      title: "任务二",
      command: `printf 'start-2\\n' >> ${orderFile}; sleep 0.2; printf 'end-2\\n' >> ${orderFile}; printf ok-2`,
    });
    setNextRunAt(first.id, "2026-12-09T23:59:00.000Z");
    setNextRunAt(second.id, "2026-12-09T23:59:30.000Z");

    await tick("2026-12-10T00:00:00.000Z");

    const order = (await readFile(orderFile, "utf8")).trim().split("\n");

    expect(order).toEqual(["start-1", "end-1", "start-2", "end-2"]);
    expect(env.state.scheduledJobRuns.listByJob(first.id)[0]?.state).toBe("succeeded");
    expect(env.state.scheduledJobRuns.listByJob(second.id)[0]?.state).toBe("succeeded");
  });
});

describe("重启恢复", () => {
  it("遗留的 running 轮次标记为 unknown，同一轮次不再领取", async () => {
    const job = createJob();
    setNextRunAt(job.id, "2026-12-09T23:59:00.000Z");
    env.state.scheduledJobRuns.insert({
      id: "run-crashed",
      jobId: job.id,
      occurrenceAt: "2026-12-09T23:59:00.000Z",
      state: "running",
      startedAt: "2026-12-09T23:59:00.000Z",
    });

    const restarted = env.createRunner();

    await tick("2026-12-10T00:00:00.000Z", restarted);
    await restarted.stop();

    const runs = env.state.scheduledJobRuns.listByJob(job.id);

    expect(runs.map((run) => run.state)).toEqual(["unknown"]);
    expect(runs[0]?.error).toBe("进程重启时定时任务正在执行，结果未知");
    expect(env.adapter.sent).toEqual([]);
    expect(env.state.scheduledJobs.require(job.id).status).toBe("active");
  });

  it("一次性任务已触发但未收尾时按已完成恢复", async () => {
    const job = createAgentJob({
      prompt: "写日报",
      expression: "2026-12-10T02:00:00Z",
    });
    env.state.scheduledJobs.update(job.id, { nextRunAt: null });
    env.state.scheduledJobRuns.insert({
      id: "run-once",
      jobId: job.id,
      occurrenceAt: "2026-12-10T01:59:59.000Z",
      state: "running",
      startedAt: "2026-12-10T01:59:59.000Z",
    });

    await tick("2026-12-10T02:00:30.000Z");

    expect(env.state.scheduledJobs.require(job.id).status).toBe("done");
    expect(env.state.scheduledJobRuns.listByJob(job.id)[0]?.state).toBe("unknown");
  });
});

describe("一次性任务与立即执行", () => {
  it("一次性任务触发后转 done", async () => {
    const job = createJob({ expression: "2026-12-10T02:00:00Z" });
    setNextRunAt(job.id, "2026-12-10T02:00:00.000Z");

    await tick("2026-12-10T02:00:00.000Z");

    const finished = env.state.scheduledJobs.require(job.id);

    expect(finished.status).toBe("done");
    expect(finished.nextRunAt).toBeUndefined();
    expect(env.state.scheduledJobRuns.listByJob(job.id)[0]?.state).toBe("succeeded");
  });

  it("立即执行不改变 next_run_at", async () => {
    const job = createJob();
    const before = env.state.scheduledJobs.require(job.id).nextRunAt;

    const run = await env.service.runNow(job.id);

    expect(run.state).toBe("succeeded");
    expect(env.state.scheduledJobs.require(job.id).nextRunAt).toBe(before);
    expect(env.adapter.sent).toHaveLength(1);
  });

  it("立即执行遵守同任务并发限制", async () => {
    const job = createJob();
    env.state.scheduledJobRuns.insert({
      id: "run-active",
      jobId: job.id,
      occurrenceAt: "2026-12-09T23:59:00.000Z",
      state: "running",
    });

    await expect(env.service.runNow(job.id)).rejects.toThrow("任务正在执行");
  });
});

describe("失败可见", () => {
  it("命令退出非零时记录退出码与标准错误摘要", async () => {
    const job = createJob({ command: "printf 'boom\\n' >&2; exit 3" });

    const run = await env.service.runNow(job.id);

    expect(run.state).toBe("failed");
    expect(run.error).toContain("退出码 3");
    expect(run.error).toContain("boom");

    const notice = env.adapter.sent.at(-1);

    expect(notice?.blocks[0]).toMatchObject({
      kind: "text",
      text: expect.stringContaining("任务「日报」执行失败"),
    });
    expect(env.state.scheduledJobs.require(job.id).failureCount).toBe(1);
  });

  it("连续失败达到五次自动暂停", async () => {
    const job = createJob({ command: "exit 4" });

    for (let attempt = 0; attempt < 5; attempt += 1) {
      await env.service.runNow(job.id);
    }

    const finished = env.state.scheduledJobs.require(job.id);

    expect(finished.failureCount).toBe(5);
    expect(finished.status).toBe("paused");
    expect(finished.nextRunAt).toBeUndefined();
  });

  it("成功一次后清除失败计数", async () => {
    const failing = createJob({ command: "exit 2" });
    await env.service.runNow(failing.id);

    env.state.scheduledJobs.update(failing.id, { command: "printf ok" });
    await env.service.runNow(failing.id);

    expect(env.state.scheduledJobs.require(failing.id).failureCount).toBe(0);
  });
});

describe("卡片投递", () => {
  it("card 任务把首个标题行当作卡片标题，其余正文放进段落", async () => {
    const job = createJob({
      delivery: "card",
      command: "printf '## 科技日报 12月10日\\n\\n- 第一条\\n- 第二条'",
    });

    await env.service.runNow(job.id);

    expect(env.adapter.sent[0]?.blocks).toEqual([
      {
        kind: "card",
        title: "科技日报 12月10日",
        markdown: "- 第一条\n- 第二条",
      },
    ]);
  });

  it("正文没有标题行时用任务标题", async () => {
    const job = createJob({ delivery: "card" });

    await env.service.runNow(job.id);

    expect(env.adapter.sent[0]?.blocks).toEqual([{ kind: "card", title: "日报", markdown: "ok" }]);
  });

  it("markdown 任务仍然发送文本块", async () => {
    const job = createJob();

    await env.service.runNow(job.id);

    expect(env.adapter.sent[0]?.blocks).toEqual([{ kind: "text", text: "ok", format: "markdown" }]);
  });
});

describe("投递结果未知", () => {
  it("记录 unknown 与消息 ID 并停止自动重发", async () => {
    const job = createJob();
    const receipt: DeliveryReceipt = {
      id: "receipt-unknown",
      target: {
        botId: env.bot.id,
        channel: "feishu",
        tenantOrDomain: "tenant-jobs",
        chatId: JOB_CHAT,
        threadId: JOB_THREAD,
      },
      status: "unknown",
      platformMessageId: "om_unknown",
      error: { message: "请求超时" },
      createdAt: "2026-12-10T00:00:00.000Z",
    };
    env.adapter.receipts.push(receipt);

    const run = await env.service.runNow(job.id);

    expect(run.state).toBe("unknown");
    expect(run.messageId).toBe("om_unknown");
    expect(run.error).toContain("请求超时");
    expect(env.adapter.sent).toHaveLength(1);
    expect(env.state.scheduledJobRuns.listByJob(job.id)).toHaveLength(1);
  });

  it("投递抛出异常时按结果未知处理", async () => {
    const job = createJob();
    env.adapter.send = async () => {
      throw new Error("连接中断");
    };

    const run = await env.service.runNow(job.id);

    expect(run.state).toBe("unknown");
    expect(run.error).toBe("连接中断");
    expect(env.state.scheduledJobs.require(job.id).failureCount).toBe(1);
  });
});

describe("agent 任务", () => {
  it("任务会话保留会话文件，且不创建聊天回合与绑定", async () => {
    const job = createAgentJob();

    const run = await env.service.runNow(job.id);

    expect(run.state).toBe("failed");
    expect(run.error).toBe("任务没有输出");
    expect(run.sessionFile).toMatch(new RegExp(`sessions/jobs/${job.id}/`));
    expect(env.state.turns.listByTarget(`job\u0001${job.id}`)).toEqual([]);
    expect(env.state.bindings.list()).toEqual([]);

    const notice = env.adapter.sent.at(-1);

    expect(notice?.target.chatId).toBe(JOB_CHAT);
    expect(notice?.target.threadId).toBe(JOB_THREAD);
    expect(notice?.blocks[0]).toMatchObject({
      kind: "text",
      text: "任务「日报」执行失败：任务没有输出",
    });
  });

  it("任务指定模型不可用时记录失败", async () => {
    const job = createAgentJob({
      prompt: "写一段日报",
      model: { provider: "missing", id: "no-model" },
    });

    const run = await env.service.runNow(job.id);

    expect(run.state).toBe("failed");
    expect(run.error).toBe("模型不可用：missing/no-model");
  });

  it("Bot 默认模型不可用时记录失败", async () => {
    await env.cleanup();
    env = await createJobsTestEnv({
      bot: { model: { provider: "missing", id: "bot-model" } },
    });
    const job = createAgentJob();

    const run = await env.service.runNow(job.id);

    expect(run.error).toBe("模型不可用：missing/bot-model");
  });
});

describe("投递目标", () => {
  it("命令任务发送到任务记录中的聊天与线程", async () => {
    const job = createJob();

    await env.service.runNow(job.id);

    expect(env.adapter.sent[0]?.target).toEqual({
      botId: env.bot.id,
      channel: "feishu",
      tenantOrDomain: "tenant-jobs",
      chatId: JOB_CHAT,
      threadId: JOB_THREAD,
    });
    expect(env.state.bindings.list()).toEqual([]);
    expect(env.state.turns.listByTarget(`job\u0001${job.id}`)).toEqual([]);
  });

  it("默认工作区不存在时先创建目录再执行命令", async () => {
    const job = createJob();

    await rm(env.workspace, { recursive: true, force: true });

    const run = await env.service.runNow(job.id);

    expect(run.state).toBe("succeeded");
    const info = await stat(env.workspace);
    expect(info.isDirectory()).toBe(true);
  });

  it("任务结果只出现在目标聊天，不创建聊天回合与绑定", async () => {
    const job = createJob();

    await env.service.runNow(job.id);

    expect(env.state.bindings.list()).toEqual([]);
    expect(env.state.turns.listByTarget(`job\u0001${job.id}`)).toEqual([]);
    expect(env.state.turns.countByState("succeeded")).toBe(0);
  });
});
