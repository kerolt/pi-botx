import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { type Static, Type } from "typebox";
import { JobError } from "../jobs/schedule.ts";
import { parseModelRef, type ScheduleService, targetKeyOf } from "../jobs/service.ts";
import type { ScheduledJob } from "../state/types.ts";

const JobToolParams = Type.Object(
  {
    action: Type.Union([
      Type.Literal("create"),
      Type.Literal("list"),
      Type.Literal("pause"),
      Type.Literal("resume"),
      Type.Literal("run"),
      Type.Literal("remove"),
    ]),
    id: Type.Optional(Type.String({ minLength: 1, maxLength: 128 })),
    title: Type.Optional(Type.String({ minLength: 1, maxLength: 128 })),
    kind: Type.Optional(Type.Union([Type.Literal("agent"), Type.Literal("command")])),
    prompt: Type.Optional(Type.String({ minLength: 1, maxLength: 65536 })),
    command: Type.Optional(Type.String({ minLength: 1, maxLength: 65536 })),
    expression: Type.Optional(Type.String({ minLength: 1, maxLength: 256 })),
    timezone: Type.Optional(Type.String({ minLength: 1, maxLength: 128 })),
    model: Type.Optional(Type.String({ minLength: 3, maxLength: 256 })),
    catchUpMinutes: Type.Optional(Type.Integer({ minimum: 0, maximum: 10080 })),
    delivery: Type.Optional(Type.Union([Type.Literal("markdown"), Type.Literal("card")])),
  },
  { additionalProperties: false },
);

type JobToolInput = Static<typeof JobToolParams>;

/**
 * 聊天内的定时任务工具。投递目标与创建者取自当前正在运行的回合，
 * 模型不能指定聊天标识；权限由 `ScheduleService` 校验。
 */
export function createJobTool(
  service: ScheduleService,
  targetKey: string,
): ToolDefinition<typeof JobToolParams> {
  return {
    name: "job",
    label: "定时任务",
    description: [
      "创建和管理当前聊天的定时任务。",
      "action=create 需要 title、kind，kind=agent 时提供 prompt，kind=command 时提供 command；",
      "expression 是五段 cron（如 `0 9 * * 1-5`）或带时区标记的一次性 ISO 时间点。",
      "timezone 为 IANA 时区，省略时使用默认时区；model 使用 provider/id，省略时按 Bot 与 Pi 默认模型。",
      "delivery 为 markdown 或 card，省略时为 markdown 消息。",
      "action=list 列出任务；pause/resume/run/remove 需要 id。",
    ].join(""),
    parameters: JobToolParams,
    promptSnippet: "job：在当前聊天创建、查看、暂停、恢复、执行或删除定时任务",
    execute: async (_toolCallId, params) => {
      try {
        const text = await runJobAction(service, targetKey, params);

        return { content: [{ type: "text", text }], details: undefined };
      } catch (error) {
        if (error instanceof JobError) {
          return {
            content: [{ type: "text", text: error.message }],
            details: undefined,
            isError: true,
          };
        }

        throw error;
      }
    },
  };
}

async function runJobAction(
  service: ScheduleService,
  targetKey: string,
  params: JobToolInput,
): Promise<string> {
  const actor = service.resolveChatActor(targetKey);

  if (params.action === "list") {
    service.assertCanList(actor.bot, actor.sender.id);

    return describeJobs(service.listForTarget(targetKey));
  }

  if (params.action === "create") {
    service.assertCanModify(actor.bot, actor.sender.id);

    const job = service.create({
      botId: actor.target.botId,
      tenantOrDomain: actor.target.tenantOrDomain,
      chatId: actor.target.chatId,
      ...(actor.target.threadId === undefined ? {} : { threadId: actor.target.threadId }),
      creatorId: actor.sender.id,
      creatorName: actor.sender.name ?? actor.sender.id,
      title: requireField(params.title, "title"),
      kind: requireField(params.kind, "kind"),
      ...(params.prompt === undefined ? {} : { prompt: params.prompt }),
      ...(params.command === undefined ? {} : { command: params.command }),
      ...(params.model === undefined ? {} : { model: parseModelRef(params.model) }),
      expression: requireField(params.expression, "expression"),
      ...(params.timezone === undefined ? {} : { timezone: params.timezone }),
      ...(params.catchUpMinutes === undefined ? {} : { catchUpMinutes: params.catchUpMinutes }),
      ...(params.delivery === undefined ? {} : { delivery: params.delivery }),
    });

    return `已创建定时任务 ${job.id}：${job.title}，下次执行 ${job.nextRunAt ?? "无"}`;
  }

  const job = requireJob(service, targetKey, requireField(params.id, "id"));
  service.assertCanModify(actor.bot, actor.sender.id);

  switch (params.action) {
    case "pause": {
      const paused = service.pause(job.id);

      return `已暂停定时任务 ${paused.id}：${paused.title}`;
    }
    case "resume": {
      const resumed = service.resume(job.id);

      return `已恢复定时任务 ${resumed.id}：${resumed.title}，下次执行 ${resumed.nextRunAt ?? "无"}`;
    }
    case "remove": {
      service.remove(job.id);

      return `已删除定时任务 ${job.id}：${job.title}`;
    }
    case "run": {
      const run = await service.runNow(job.id);

      return `已执行定时任务 ${job.id}：${run.state}${run.error === undefined ? "" : `，${run.error}`}`;
    }
  }
}

function requireJob(service: ScheduleService, targetKey: string, id: string): ScheduledJob {
  const job = service.find(id);

  if (job === undefined) {
    throw new JobError(`定时任务不存在：${id}`);
  }

  if (targetKeyOf(job) !== targetKey) {
    throw new JobError(`定时任务不属于当前聊天：${id}`);
  }

  return job;
}

function requireField<T>(value: T | undefined, name: string): T {
  if (value === undefined) {
    throw new JobError(`缺少参数 ${name}`);
  }

  return value;
}

function describeJobs(jobs: readonly ScheduledJob[]): string {
  if (jobs.length === 0) {
    return "当前聊天没有定时任务。";
  }

  return jobs
    .map((job) => {
      const schedule = `${job.expression}（${job.timezone}）`;
      const target = job.nextRunAt === undefined ? "" : `，下次 ${job.nextRunAt}`;

      return [
        `${job.id}`,
        job.title,
        `${job.kind} ${job.status}`,
        schedule,
        `失败 ${job.failureCount} 次${target}`,
      ].join(" | ");
    })
    .join("\n");
}
