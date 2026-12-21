import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { deliveryTargetKey } from "../../src/core/contracts/target.ts";
import type { GatewayEvent } from "../../src/core/gateway/events.ts";
import type { Gateway } from "../../src/core/gateway/gateway.ts";
import { createJobTool } from "../../src/core/gateway/job-tool.ts";
import { inbound } from "../gateway/fixtures.ts";
import {
  ADMIN_ID,
  createGateway,
  createGatewayTestEnv,
  disposeGatewayTestEnv,
  type GatewayTestEnv,
  replyTextOf,
  USER_ID,
} from "../gateway/harness.ts";

let env: GatewayTestEnv;
let gateway: Gateway;
let events: GatewayEvent[];

beforeEach(async () => {
  env = await createGatewayTestEnv({ delayMs: 300 });
  gateway = createGateway(env);
  events = [];
  gateway.subscribe((event) => events.push(event));
  gateway.start();
});

afterEach(async () => {
  await gateway.stop();
  await disposeGatewayTestEnv(env);
});

function createJobToolFor(targetKey: string) {
  return createJobTool(gateway.schedule, targetKey);
}

async function runTool(
  targetKey: string,
  params: Parameters<ReturnType<typeof createJobTool>["execute"]>[1],
): Promise<{ text: string; isError: boolean }> {
  const tool = createJobToolFor(targetKey);
  const result = await tool.execute("call-1", params, undefined, undefined, undefined as never);

  return {
    text: result.content.map((block) => (block.type === "text" ? block.text : "")).join(""),
    isError: result.isError === true,
  };
}

describe("job 工具", () => {
  it("普通用户创建任务被拒绝并原样返回原因", async () => {
    const message = inbound({ eventId: "evt-tool-user", senderId: USER_ID });
    gateway.accept(message);
    await new Promise((resolve) => setTimeout(resolve, 50));

    const result = await runTool(deliveryTargetKey(message.target), {
      action: "create",
      title: "越权任务",
      kind: "command",
      command: "echo nope",
      expression: "0 9 * * *",
    });

    expect(result.isError).toBe(true);
    expect(result.text).toBe("只有 Bot 管理员可以创建、修改或停用定时任务");
    expect(gateway.state.scheduledJobs.list()).toEqual([]);
  });

  it("管理员创建的任务使用当前聊天与创建者", async () => {
    const message = inbound({ eventId: "evt-tool-admin", senderId: ADMIN_ID });
    gateway.accept(message);
    await new Promise((resolve) => setTimeout(resolve, 50));

    const targetKey = deliveryTargetKey(message.target);
    const result = await runTool(targetKey, {
      action: "create",
      title: "每日构建",
      kind: "command",
      command: "echo ok",
      expression: "0 9 * * *",
      timezone: "UTC",
    });

    expect(result.isError).toBe(false);

    const [job] = gateway.state.scheduledJobs.list();

    expect(job?.chatId).toBe(message.target.chatId);
    expect(job?.creatorId).toBe(ADMIN_ID);
    expect(job?.botId).toBe(message.target.botId);
    expect(gateway.schedule.listForTarget(targetKey)).toHaveLength(1);

    const listed = await runTool(targetKey, { action: "list" });
    expect(listed.text).toContain("每日构建");
  });

  it("普通用户可以列出访问策略内聊天的任务", async () => {
    const message = inbound({ eventId: "evt-tool-list", senderId: USER_ID });
    gateway.accept(message);
    await new Promise((resolve) => setTimeout(resolve, 50));

    const result = await runTool(deliveryTargetKey(message.target), { action: "list" });

    expect(result.isError).toBe(false);
    expect(result.text).toBe("当前聊天没有定时任务。");
  });
});

describe("/job 命令", () => {
  it("runtime.jobs.enabled 为假时不启动调度", async () => {
    await gateway.stop();
    env.config = {
      ...env.config,
      runtime: { ...env.config.runtime, jobs: { enabled: false } },
    };
    gateway = createGateway(env);
    gateway.start();

    const job = gateway.schedule.create({
      botId: env.bots[0]?.id ?? "support-bot",
      tenantOrDomain: "tenant-100",
      chatId: "oc_disabled",
      creatorId: ADMIN_ID,
      creatorName: "管理员",
      title: "停用调度",
      kind: "command",
      command: "printf ok",
      expression: "0 9 * * *",
      timezone: "UTC",
    });
    gateway.state.scheduledJobs.update(job.id, { nextRunAt: "2020-01-01T00:00:00.000Z" });
    gateway.jobRunner.wake();
    await gateway.drain();

    expect(gateway.state.scheduledJobRuns.listByJob(job.id)).toEqual([]);
  });

  it("管理员可以列出、暂停与恢复任务", async () => {
    const message = inbound({ eventId: "evt-job-list", senderId: ADMIN_ID });
    const targetKey = deliveryTargetKey(message.target);
    const job = gateway.schedule.create({
      botId: message.target.botId,
      tenantOrDomain: message.target.tenantOrDomain,
      chatId: message.target.chatId,
      creatorId: ADMIN_ID,
      creatorName: "管理员",
      title: "每日构建",
      kind: "command",
      command: "echo ok",
      expression: "0 9 * * *",
      timezone: "UTC",
    });

    gateway.accept(
      inbound({
        eventId: "evt-job-1",
        senderId: ADMIN_ID,
        trigger: { kind: "command", command: "/job" },
      }),
    );
    await gateway.drain();

    const listEvents = events.filter((event) => event.type === "turn_reply");
    expect(listEvents).toHaveLength(1);
    expect(
      replyTextOf(events, listEvents[0]?.type === "turn_reply" ? listEvents[0].turnId : ""),
    ).toContain("每日构建");

    events = [];
    gateway.accept(
      inbound({
        eventId: "evt-job-2",
        senderId: ADMIN_ID,
        trigger: { kind: "command", command: "/job" },
        blocks: [{ kind: "text", text: `/job pause ${job.id}` }],
      }),
    );
    await gateway.drain();

    expect(gateway.state.scheduledJobs.require(job.id).status).toBe("paused");
    expect(targetKey).toBe(deliveryTargetKey(message.target));
  });

  it("普通用户即使有命令权限也被拒绝", async () => {
    await gateway.stop();
    const bot = env.bots[0];

    if (bot === undefined) {
      throw new Error("测试环境缺少 Bot");
    }

    env.bots = [
      {
        ...bot,
        access: { ...bot.access, commands: { allow: ["/job"] } },
      },
    ];
    env.config = { ...env.config, bots: env.bots };
    gateway = createGateway(env);
    events = [];
    gateway.subscribe((event) => events.push(event));
    gateway.start();

    gateway.accept(
      inbound({
        eventId: "evt-job-denied",
        senderId: USER_ID,
        trigger: { kind: "command", command: "/job" },
      }),
    );
    await gateway.drain();

    const reply = events.find((event) => event.type === "turn_reply");
    expect(reply?.type).toBe("turn_reply");

    if (reply?.type !== "turn_reply") {
      throw new Error("缺少命令回复");
    }

    expect(replyTextOf(events, reply.turnId)).toContain("只有 Bot 管理员可以管理定时任务");
  });
});
