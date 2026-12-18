import { randomUUID } from "node:crypto";
import type { ResolvedJobsConfig } from "../config/schema.ts";
import { parseInboundMessage } from "../contracts/message.ts";
import type { MessageActor } from "../contracts/primitives.ts";
import { type DeliveryTarget, deliveryTargetKey } from "../contracts/target.ts";
import type { Bot, ModelRef } from "../domain/bot.ts";
import type { StateStore } from "../state/store.ts";
import type {
  JobDelivery,
  JobKind,
  ScheduledJob,
  ScheduledJobPatch,
  ScheduledJobRun,
} from "../state/types.ts";
import { JobError, nextOccurrence, parseJobSchedule } from "./schedule.ts";

/** 任务创建与修改的输入。投递目标与创建者由服务端补齐。 */
export interface CreateJobInput {
  botId: string;
  tenantOrDomain: string;
  chatId: string;
  threadId?: string;
  creatorId: string;
  creatorName: string;
  title: string;
  kind: JobKind;
  prompt?: string;
  command?: string;
  model?: ModelRef;
  expression: string;
  timezone?: string;
  catchUpMinutes?: number;
  delivery?: JobDelivery;
}

export interface UpdateJobInput {
  title?: string;
  prompt?: string;
  command?: string;
  model?: ModelRef | null;
  expression?: string;
  timezone?: string;
  catchUpMinutes?: number | null;
  delivery?: JobDelivery;
}

export interface JobActor {
  bot: Bot;
  sender: MessageActor;
  target: DeliveryTarget;
  targetKey: string;
}

/** 立即执行由执行器提供，服务本身不启动会话。 */
export interface JobExecutor {
  runNow(jobId: string): Promise<ScheduledJobRun>;
}

export interface ScheduleServiceOptions {
  state: StateStore;
  config: ResolvedJobsConfig;
  /** 运行期的 Bot 集合，权限与渠道都从这里读取。 */
  bots: () => ReadonlyMap<string, Bot>;
  now?: () => Date;
}

/**
 * 定时任务的管理服务。校验日程、时区、最小间隔与每个 Bot 的任务上限，
 * 并按 Bot 管理员限制修改类动作。
 */
export class ScheduleService {
  readonly #state: StateStore;
  readonly #config: ResolvedJobsConfig;
  readonly #bots: () => ReadonlyMap<string, Bot>;
  readonly #now: () => Date;
  #executor: JobExecutor | undefined;
  #changeHook: (() => void) | undefined;

  constructor(options: ScheduleServiceOptions) {
    this.#state = options.state;
    this.#config = options.config;
    this.#bots = options.bots;
    this.#now = options.now ?? (() => new Date());
  }

  setExecutor(executor: JobExecutor): void {
    this.#executor = executor;
  }

  /** 任务发生变化后通知调度器重算定时器，新建的任务不必等到下一次唤醒。 */
  setChangeHook(hook: () => void): void {
    this.#changeHook = hook;
  }

  get config(): ResolvedJobsConfig {
    return this.#config;
  }

  list(options: { botId?: string } = {}): ScheduledJob[] {
    return this.#state.scheduledJobs.list(options);
  }

  find(id: string): ScheduledJob | undefined {
    return this.#state.scheduledJobs.find(id);
  }

  require(id: string): ScheduledJob {
    return this.#state.scheduledJobs.require(id);
  }

  runs(id: string, limit = 50): ScheduledJobRun[] {
    return this.#state.scheduledJobRuns.listByJob(this.require(id).id, limit);
  }

  create(input: CreateJobInput): ScheduledJob {
    this.#requireEnabledOrExistingBot(input.botId);
    this.#assertKindFields(input.kind, input.prompt, input.command);
    this.#assertTitle(input.title);

    if (this.#state.scheduledJobs.countOpenByBot(input.botId) >= this.#config.maxJobsPerBot) {
      throw new JobError(
        `Bot ${input.botId} 的任务数量已达上限 ${this.#config.maxJobsPerBot}，请先删除不再使用的任务`,
      );
    }

    const bot = this.#requireBot(input.botId);
    const timezone = input.timezone ?? this.#config.defaultTimezone;
    const expression = input.expression.trim();
    const catchUpMinutes =
      input.catchUpMinutes === undefined
        ? undefined
        : this.#assertCatchUpMinutes(input.catchUpMinutes);
    const now = this.#now();
    const schedule = parseJobSchedule({
      expression,
      timezone,
      minIntervalMinutes: this.#config.minIntervalMinutes,
      now,
    });
    const nextRunAt = nextOccurrence(schedule, now);

    if (schedule.kind === "once" && nextRunAt === undefined) {
      throw new JobError(`一次性时间点必须晚于当前时间：${expression}`);
    }

    if (nextRunAt === undefined) {
      throw new JobError(`时间表达式没有未来的触发时间：${expression}`);
    }

    const job = this.#state.scheduledJobs.insert({
      id: randomUUID(),
      botId: bot.id,
      channel: bot.channel,
      tenantOrDomain: input.tenantOrDomain,
      chatId: input.chatId,
      ...(input.threadId === undefined ? {} : { threadId: input.threadId }),
      creatorId: input.creatorId,
      creatorName: input.creatorName,
      title: input.title.trim(),
      kind: input.kind,
      ...(input.prompt === undefined ? {} : { prompt: input.prompt }),
      ...(input.command === undefined ? {} : { command: input.command }),
      ...(input.model === undefined ? {} : { model: formatModelRef(input.model) }),
      expression,
      timezone,
      ...(catchUpMinutes === undefined ? {} : { catchUpMinutes }),
      ...(input.delivery === undefined ? {} : { delivery: input.delivery }),
      nextRunAt: nextRunAt.toISOString(),
    });

    this.#changed();

    return job;
  }

  update(id: string, input: UpdateJobInput): ScheduledJob {
    const job = this.require(id);
    const expression = input.expression?.trim() ?? job.expression;
    const timezone = input.timezone ?? job.timezone;
    const prompt = input.prompt ?? job.prompt;
    const command = input.command ?? job.command;

    this.#assertKindFields(job.kind, prompt, command);
    this.#assertTitle(input.title ?? job.title);

    const scheduleChanged = expression !== job.expression || timezone !== job.timezone;
    const now = this.#now();
    const schedule = parseJobSchedule({
      expression,
      timezone,
      minIntervalMinutes: this.#config.minIntervalMinutes,
      now,
    });
    const nextRunAt = scheduleChanged ? nextOccurrence(schedule, now) : undefined;

    if (scheduleChanged && nextRunAt === undefined) {
      throw new JobError(`时间表达式没有未来的触发时间：${expression}`);
    }

    const patch: ScheduledJobPatch = {
      expression,
      timezone,
      ...(input.delivery === undefined ? {} : { delivery: input.delivery }),
      ...(input.title === undefined ? {} : { title: input.title.trim() }),
      ...(input.prompt === undefined ? {} : { prompt: input.prompt }),
      ...(input.command === undefined ? {} : { command: input.command }),
      ...(input.model === undefined
        ? {}
        : { model: input.model === null ? null : formatModelRef(input.model) }),
    };

    if (input.catchUpMinutes === null) {
      patch.catchUpMinutes = null;
    } else if (input.catchUpMinutes !== undefined) {
      patch.catchUpMinutes = this.#assertCatchUpMinutes(input.catchUpMinutes);
    }

    if (nextRunAt !== undefined) {
      patch.nextRunAt = job.status === "active" ? nextRunAt.toISOString() : null;
    }

    const updated = this.#state.scheduledJobs.update(id, patch);
    this.#changed();

    return updated;
  }

  pause(id: string): ScheduledJob {
    const job = this.require(id);

    if (job.status === "paused") {
      return job;
    }

    if (job.status === "done") {
      throw new JobError(`已完成的任务不能暂停：${job.id}`);
    }

    const paused = this.#state.scheduledJobs.update(id, { status: "paused", nextRunAt: null });
    this.#changed();

    return paused;
  }

  resume(id: string): ScheduledJob {
    const job = this.require(id);

    if (job.status === "active") {
      return job;
    }

    if (job.status === "done") {
      throw new JobError(`已完成的任务不能恢复：${job.id}`);
    }

    const now = this.#now();
    const schedule = parseJobSchedule({
      expression: job.expression,
      timezone: job.timezone,
      minIntervalMinutes: this.#config.minIntervalMinutes,
      now,
    });
    const nextRunAt = nextOccurrence(schedule, now);

    if (nextRunAt === undefined) {
      throw new JobError(`时间表达式没有未来的触发时间：${job.expression}`);
    }

    const resumed = this.#state.scheduledJobs.update(id, {
      status: "active",
      nextRunAt: nextRunAt.toISOString(),
      failureCount: 0,
    });
    this.#changed();

    return resumed;
  }

  remove(id: string): void {
    const job = this.require(id);

    if (this.#state.scheduledJobRuns.findRunning(job.id) !== undefined) {
      throw new JobError(`任务正在执行，无法删除：${job.id}`);
    }

    this.#state.scheduledJobs.delete(id);
    this.#changed();
  }

  async runNow(id: string): Promise<ScheduledJobRun> {
    const job = this.require(id);

    if (this.#executor === undefined) {
      throw new JobError("定时任务执行器未启动");
    }

    if (job.status === "done") {
      throw new JobError(`已完成的任务不能立即执行：${job.id}`);
    }

    return this.#executor.runNow(id);
  }

  /** 当前目标键正在运行的聊天回合中的发送者与投递目标。 */
  resolveChatActor(targetKey: string): JobActor {
    const turn = this.#state.turns
      .listByTarget(targetKey)
      .find((candidate) => candidate.state === "running");

    if (turn === undefined || turn.payloadJson === undefined) {
      throw new JobError("当前没有正在运行的聊天回合，无法确认操作者");
    }

    const message = parseInboundMessage(JSON.parse(turn.payloadJson));
    const bot = this.#requireBot(message.target.botId);

    if (deliveryTargetKey(message.target) !== targetKey) {
      throw new JobError("正在运行的回合与目标聊天不一致");
    }

    return { bot, sender: message.sender, target: message.target, targetKey };
  }

  assertCanModify(bot: Bot, senderId: string): void {
    if (!bot.access.admins.includes(senderId)) {
      throw new JobError("只有 Bot 管理员可以创建、修改或停用定时任务");
    }
  }

  assertCanList(bot: Bot, senderId: string): void {
    const allowed =
      bot.access.admins.includes(senderId) ||
      bot.access.directUsers.includes(senderId) ||
      bot.access.groups.includes(senderId) ||
      bot.access.commands.allow.includes("*");

    if (!allowed) {
      throw new JobError("当前用户没有查看定时任务的权限");
    }
  }

  /** 目标聊天中的任务，聊天内 list 与修改共用。 */
  listForTarget(targetKey: string): ScheduledJob[] {
    return this.#state.scheduledJobs
      .list()
      .filter((job) => targetKeyOf(job) === targetKey)
      .sort((left, right) => left.createdAt.localeCompare(right.createdAt));
  }

  #requireBot(botId: string): Bot {
    const bot = this.#bots().get(botId);

    if (bot === undefined) {
      throw new JobError(`Bot 不存在：${botId}`);
    }

    return bot;
  }

  #requireEnabledOrExistingBot(botId: string): Bot {
    const bot = this.#requireBot(botId);

    if (!bot.enabled) {
      throw new JobError(`Bot 已停用：${bot.id}`);
    }

    return bot;
  }

  #assertKindFields(kind: JobKind, prompt: string | undefined, command: string | undefined): void {
    if (kind === "agent" && (prompt === undefined || prompt.trim() === "")) {
      throw new JobError("agent 任务需要非空的 prompt");
    }

    if (kind === "command" && (command === undefined || command.trim() === "")) {
      throw new JobError("command 任务需要非空的 command");
    }
  }

  #assertTitle(title: string): void {
    const trimmed = title.trim();

    if (trimmed === "" || trimmed.length > 128) {
      throw new JobError("任务标题长度必须在 1 到 128 个字符之间");
    }
  }

  #assertCatchUpMinutes(value: number): number {
    if (!Number.isInteger(value) || value < 0 || value > 10_080) {
      throw new JobError(`catchUpMinutes 必须是 0 到 10080 之间的整数，收到 ${value}`);
    }

    return value;
  }

  #changed(): void {
    this.#changeHook?.();
  }
}

export function formatModelRef(model: ModelRef): string {
  return `${model.provider}/${model.id}`;
}

export function parseModelRef(value: string): ModelRef {
  const separator = value.indexOf("/");

  if (separator <= 0 || separator === value.length - 1) {
    throw new JobError(`模型必须使用 provider/id 形式：${value}`);
  }

  return { provider: value.slice(0, separator), id: value.slice(separator + 1) };
}

/** 任务记录的投递目标键。 */
export function targetKeyOf(job: ScheduledJob): string {
  return deliveryTargetKey({
    botId: job.botId,
    channel: job.channel,
    tenantOrDomain: job.tenantOrDomain,
    chatId: job.chatId,
    ...(job.threadId === undefined ? {} : { threadId: job.threadId }),
  });
}
