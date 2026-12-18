import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import type { ResolvedJobsConfig } from "../config/schema.ts";
import type { CardBlock } from "../contracts/blocks.ts";
import type { ChannelAdapter } from "../contracts/channel.ts";
import { assertOutboundSupported } from "../contracts/channel.ts";
import type { DeliveryReceipt } from "../contracts/delivery.ts";
import type { OutboundMessage } from "../contracts/message.ts";
import { parseDeliveryTarget } from "../contracts/target.ts";
import type { Bot } from "../domain/bot.ts";
import type { PersonaPreset } from "../domain/persona.ts";
import type { PiRuntime } from "../runtime/runtime.ts";
import type { StateStore } from "../state/store.ts";
import type { JobRunFinalState, ScheduledJob, ScheduledJobRun } from "../state/types.ts";
import { JobError, nextOccurrence, parseJobSchedule } from "./schedule.ts";
import { parseModelRef } from "./service.ts";

/** 任务运行失败后自动暂停的连续失败次数。 */
export const MAX_CONSECUTIVE_FAILURES = 5;

/** 单次定时器上限：六小时。 */
export const MAX_TIMER_MS = 6 * 60 * 60 * 1000;

/** 并发位满时重新检查的间隔。 */
const BUSY_RETRY_MS = 1000;

/** 命令输出的上限，避免异常输出占满内存。 */
const MAX_OUTPUT_BYTES = 8 * 1024 * 1024;

/** 标准错误摘要保留的行数与字符数。 */
const STDERR_LINES = 10;
const STDERR_CHARS = 1000;

const execFileAsync = promisify(execFile);

export interface JobRunnerOptions {
  state: StateStore;
  config: ResolvedJobsConfig;
  runtime: PiRuntime;
  bots: () => ReadonlyMap<string, Bot>;
  personas: () => ReadonlyMap<string, PersonaPreset>;
  /** 任务会话的默认工作区，不读取 Bot 的 workspace。 */
  defaultWorkspace: string;
  adapterFor: (botId: string) => ChannelAdapter | undefined;
  now?: () => Date;
}

interface JobExecutionResult {
  text: string;
  sessionFile?: string;
  /** 会话已建立但执行失败时的原始错误。 */
  error?: string;
}

interface DeliveryOutcome {
  state: JobRunFinalState;
  messageId?: string;
  error?: string;
}

/**
 * 定时任务执行器。按 `next_run_at` 安排定时器，单次等待不超过六小时
 * 并调用 `unref()`；到期的轮次先领取再执行，领取由唯一约束保证一次。
 */
export class JobRunner {
  readonly #state: StateStore;
  readonly #config: ResolvedJobsConfig;
  readonly #runtime: PiRuntime;
  readonly #bots: () => ReadonlyMap<string, Bot>;
  readonly #personas: () => ReadonlyMap<string, PersonaPreset>;
  readonly #defaultWorkspace: string;
  readonly #adapterFor: (botId: string) => ChannelAdapter | undefined;
  readonly #now: () => Date;
  readonly #active = new Map<string, Promise<void>>();
  #timer: NodeJS.Timeout | undefined;
  #pumpRunning = false;
  #wakeRequested = false;
  #started = false;

  constructor(options: JobRunnerOptions) {
    this.#state = options.state;
    this.#config = options.config;
    this.#runtime = options.runtime;
    this.#bots = options.bots;
    this.#personas = options.personas;
    this.#defaultWorkspace = options.defaultWorkspace;
    this.#adapterFor = options.adapterFor;
    this.#now = options.now ?? (() => new Date());
  }

  get activeCount(): number {
    return this.#active.size;
  }

  /**
   * 启动调度：把遗留的运行中记录标记为 `unknown`，
   * 然后立即扫描一次到期任务。
   */
  start(): void {
    if (this.#started) {
      return;
    }

    this.#started = true;
    this.#recover();
    this.wake();
  }

  /** 停止定时器并等待正在执行的轮次结束。 */
  async stop(): Promise<void> {
    this.#started = false;
    this.#clearTimer();
    await this.drain();
  }

  wake(): void {
    if (!this.#started) {
      return;
    }

    if (this.#pumpRunning) {
      this.#wakeRequested = true;
      return;
    }

    void this.#pump();
  }

  /** 等待当前正在执行的轮次结束。轮次错误已写入运行记录，不会向上抛出。 */
  async drain(): Promise<void> {
    while (this.#active.size > 0 || this.#pumpRunning) {
      if (this.#active.size === 0) {
        await Promise.resolve();
        continue;
      }

      await Promise.all(this.#active.values());
    }
  }

  /** 立即执行一次，不改变 `next_run_at`。同一任务已有运行中轮次时拒绝。 */
  async runNow(jobId: string): Promise<ScheduledJobRun> {
    const job = this.#state.scheduledJobs.require(jobId);

    if (
      this.#active.has(job.id) ||
      this.#state.scheduledJobRuns.findRunning(job.id) !== undefined
    ) {
      throw new JobError(`任务正在执行，无法立即执行：${job.id}`);
    }

    if (this.#active.size >= this.#config.maxConcurrentRuns) {
      throw new JobError(`并发上限 ${this.#config.maxConcurrentRuns} 已满，请稍后重试`);
    }

    const run = this.#claimManualRun(job);

    // 立即执行同样占用跨任务并发位。
    const task = this.#execute(job, run, { advance: false }).finally(() => {
      this.#active.delete(job.id);
      this.wake();
    });
    this.#active.set(job.id, task);
    await task;

    return this.#state.scheduledJobRuns.require(run.id);
  }

  /** 立即执行使用当前时间作为轮次，同一毫秒重复时顺序后移。 */
  #claimManualRun(job: ScheduledJob): ScheduledJobRun {
    const base = this.#now().getTime();

    for (let offset = 0; offset < 1000; offset += 1) {
      const occurrenceAt = new Date(base + offset).toISOString();
      const run = this.#state.scheduledJobRuns.claim({
        id: randomUUID(),
        jobId: job.id,
        occurrenceAt,
        state: "running",
        startedAt: occurrenceAt,
      });

      if (run !== undefined) {
        return run;
      }
    }

    throw new JobError(`无法领取立即执行的轮次：${job.id}`);
  }

  #recover(): void {
    this.#state.scheduledJobRuns.recoverInterrupted("进程重启时定时任务正在执行，结果未知");

    // 一次性任务已经触发但尚未收尾，重启后按已完成处理。
    for (const job of this.#state.scheduledJobs.list({ status: "active" })) {
      if (job.nextRunAt !== undefined) {
        continue;
      }

      const schedule = parseJobSchedule({
        expression: job.expression,
        timezone: job.timezone,
        minIntervalMinutes: this.#config.minIntervalMinutes,
        now: this.#now(),
      });

      if (schedule.kind === "once") {
        this.#state.scheduledJobs.update(job.id, { status: "done", nextRunAt: null });
      }
    }
  }

  async #pump(): Promise<void> {
    this.#pumpRunning = true;

    try {
      do {
        this.#wakeRequested = false;
        this.#dispatch();
      } while (this.#wakeRequested && this.#started);
    } finally {
      this.#pumpRunning = false;
      this.#scheduleTimer();
    }
  }

  #dispatch(): void {
    if (!this.#started) {
      return;
    }

    const now = this.#now();

    for (const job of this.#state.scheduledJobs.listDue(now.toISOString())) {
      if (this.#active.size >= this.#config.maxConcurrentRuns) {
        return;
      }

      const occurrenceAt = job.nextRunAt;

      if (occurrenceAt === undefined) {
        continue;
      }

      if (this.#active.has(job.id)) {
        this.#recordWithoutExecution(job, occurrenceAt, "skipped", "上一轮仍在执行");
        continue;
      }

      const lateMs = now.getTime() - Date.parse(occurrenceAt);
      const catchUpMs = (job.catchUpMinutes ?? this.#config.catchUpMinutes) * 60_000;

      if (lateMs > catchUpMs) {
        this.#recordWithoutExecution(job, occurrenceAt, "missed", "迟到超出补跑窗口");
        continue;
      }

      if (this.#state.scheduledJobRuns.findRunning(job.id) !== undefined) {
        this.#recordWithoutExecution(job, occurrenceAt, "skipped", "上一轮仍在执行");
        continue;
      }

      const run = this.#state.scheduledJobRuns.claim({
        id: randomUUID(),
        jobId: job.id,
        occurrenceAt,
        state: "running",
        startedAt: occurrenceAt,
      });

      if (run === undefined) {
        // 该轮次已经被领取过，只推进日程。
        this.#advance(job, occurrenceAt);
        continue;
      }

      this.#advance(job, occurrenceAt);
      this.#start(job, run);
    }
  }

  /** 记录 missed 或 skipped 并推进日程。 */
  #recordWithoutExecution(
    job: ScheduledJob,
    occurrenceAt: string,
    state: "missed" | "skipped",
    reason: string,
  ): void {
    // 同一轮次已有记录时保持原记录，仍然推进日程。
    this.#state.scheduledJobRuns.claim({
      id: randomUUID(),
      jobId: job.id,
      occurrenceAt,
      state,
      error: reason,
      finishedAt: this.#now().toISOString(),
    });
    this.#advance(job, occurrenceAt);
  }

  /**
   * 以本次 `occurrence_at` 为基准推进日程，并且不早于当前时间：
   * 补跑只执行一次，后续直接对齐到下一个未来时间点。
   */
  #advance(job: ScheduledJob, occurrenceAt: string): void {
    const current = this.#state.scheduledJobs.find(job.id);

    if (current === undefined) {
      return;
    }

    const schedule = parseJobSchedule({
      expression: current.expression,
      timezone: current.timezone,
      minIntervalMinutes: this.#config.minIntervalMinutes,
      now: this.#now(),
    });
    const reference = new Date(Math.max(Date.parse(occurrenceAt), this.#now().getTime()));
    const next = nextOccurrence(schedule, reference);

    if (next === undefined) {
      // 一次性时间点触发后直接转 done，重启也不会再触发。
      this.#state.scheduledJobs.update(current.id, {
        nextRunAt: null,
        ...(schedule.kind === "once" ? { status: "done" } : {}),
      });
      return;
    }

    this.#state.scheduledJobs.update(current.id, { nextRunAt: next.toISOString() });
  }

  #start(job: ScheduledJob, run: ScheduledJobRun): void {
    const task = this.#execute(job, run, { advance: true }).finally(() => {
      this.#active.delete(job.id);
      this.wake();
    });

    this.#active.set(job.id, task);
  }

  /**
   * 执行一个轮次：产生文本、投递并写入终态与任务计数。
   * 任何失败都转成运行记录，不向定时器回调抛出。
   */
  async #execute(
    job: ScheduledJob,
    run: ScheduledJobRun,
    options: { advance: boolean },
  ): Promise<void> {
    let result: JobExecutionResult | undefined;
    let failure: string | undefined;

    try {
      result = job.kind === "command" ? await this.#runCommand(job) : await this.#runAgent(job);
      failure = result.error;
    } catch (error) {
      failure = messageOf(error);
    }

    if (result?.sessionFile !== undefined) {
      this.#state.scheduledJobRuns.attachSessionFile(run.id, result.sessionFile);
    }

    if (failure === undefined && (result === undefined || result.text.trim() === "")) {
      failure = "任务没有输出";
    }

    const delivery: DeliveryOutcome =
      failure === undefined && result !== undefined
        ? await this.#deliverSafely(job, result.text)
        : { state: "failed", ...(failure === undefined ? {} : { error: failure }) };

    this.#finish(job, run, delivery, options);

    if (delivery.state === "failed") {
      // 提示投递失败不影响已经写入的运行记录。
      try {
        await this.#notifyFailure(job, delivery.error ?? "未知错误");
      } catch {
        // 提示是附加信息，失败时保留原错误。
      }
    }
  }
  #finish(
    job: ScheduledJob,
    run: ScheduledJobRun,
    delivery: DeliveryOutcome,
    options: { advance: boolean },
  ): void {
    const finishedAt = this.#now().toISOString();

    this.#state.scheduledJobRuns.finish(run.id, delivery.state, {
      ...(delivery.messageId === undefined ? {} : { messageId: delivery.messageId }),
      ...(delivery.error === undefined ? {} : { error: delivery.error }),
      finishedAt,
    });

    const current = this.#state.scheduledJobs.find(job.id);

    if (current === undefined) {
      return;
    }

    const failed = delivery.state === "failed" || delivery.state === "unknown";
    const failureCount = failed ? current.failureCount + 1 : 0;
    const exhausted = options.advance && current.nextRunAt === undefined;
    const status =
      failed && failureCount >= MAX_CONSECUTIVE_FAILURES
        ? "paused"
        : exhausted
          ? "done"
          : current.status;

    this.#state.scheduledJobs.recordRun(current.id, {
      failureCount,
      nextRunAt: status === "paused" ? null : (current.nextRunAt ?? null),
      lastRunAt: finishedAt,
      status,
    });
  }

  async #runCommand(job: ScheduledJob): Promise<JobExecutionResult> {
    if (job.command === undefined) {
      throw new JobError(`command 任务缺少命令：${job.id}`);
    }

    try {
      // 默认工作区可能尚未创建，命令任务先保证目录存在。
      await mkdir(this.#defaultWorkspace, { recursive: true, mode: 0o700 });

      const { stdout } = await execFileAsync("/bin/sh", ["-c", job.command], {
        cwd: this.#defaultWorkspace,
        encoding: "utf8",
        maxBuffer: MAX_OUTPUT_BYTES,
      });

      return { text: stdout };
    } catch (error) {
      throw new JobError(describeCommandFailure(error), { cause: error });
    }
  }

  async #runAgent(job: ScheduledJob): Promise<JobExecutionResult> {
    if (job.prompt === undefined) {
      throw new JobError(`agent 任务缺少 prompt：${job.id}`);
    }

    const bot = this.#bots().get(job.botId);

    if (bot === undefined) {
      throw new JobError(`Bot 不存在：${job.botId}`);
    }

    const persona = this.#personas().get(bot.personaId);

    if (persona === undefined) {
      throw new JobError(`PersonaPreset 不存在：${bot.personaId}`);
    }

    const model = job.model === undefined ? bot.model : parseModelRef(job.model);

    if (model !== undefined && !this.#runtime.hasModel(model.provider, model.id)) {
      throw new JobError(`模型不可用：${model.provider}/${model.id}`);
    }

    const handle = await this.#runtime.openSession({
      bot,
      targetKey: `job\u0001${job.id}`,
      persona,
      cwd: this.#defaultWorkspace,
      sessionDir: join(this.#runtime.sessionDir, "jobs", job.id),
      cancelUi: true,
      customTools: [],
      ...(model === undefined ? {} : { model }),
    });
    const sessionFile = handle.sessionFile;
    let text = "";
    let runtimeError: string | undefined;

    const unsubscribe = handle.subscribe((event) => {
      if (event.type === "text_delta") {
        text += event.delta;
      }

      // 工具调用之前的文字是过程叙述，只保留最后一次工具调用之后的助手文本。
      if (event.type === "tool_start") {
        text = "";
      }

      if (event.type === "error") {
        runtimeError = event.message;
      }
    });

    let submitError: string | undefined;

    try {
      await handle.submit(job.prompt);
    } catch (error) {
      submitError = messageOf(error);
    } finally {
      unsubscribe();
      handle.dispose();
    }

    const error = runtimeError ?? submitError;

    return {
      text,
      ...(sessionFile === undefined ? {} : { sessionFile }),
      ...(error === undefined ? {} : { error }),
    };
  }

  /** 投递前的校验失败按运行失败记录，不向定时器回调抛出。 */
  async #deliverSafely(job: ScheduledJob, text: string): Promise<DeliveryOutcome> {
    try {
      return await this.#deliver(job, text);
    } catch (error) {
      return { state: "failed", error: messageOf(error) };
    }
  }

  /** 通过渠道适配器整条发送，按 ADR 0012 区分失败与结果未知。 */
  async #deliver(job: ScheduledJob, text: string): Promise<DeliveryOutcome> {
    const adapter = this.#adapterFor(job.botId);

    if (adapter === undefined) {
      return { state: "failed", error: `Bot ${job.botId} 的渠道未连接` };
    }

    const target = parseDeliveryTarget({
      botId: job.botId,
      channel: job.channel,
      tenantOrDomain: job.tenantOrDomain,
      chatId: job.chatId,
      ...(job.threadId === undefined ? {} : { threadId: job.threadId }),
    });
    const message: OutboundMessage = {
      target,
      blocks:
        job.delivery === "card"
          ? [cardBlockOf(job, text)]
          : [
              {
                kind: "text",
                text,
                format: adapter.capabilities.markdown ? "markdown" : "plain",
              },
            ],
    };

    assertOutboundSupported(message, adapter.capabilities);

    let receipt: DeliveryReceipt;

    try {
      receipt = await adapter.send(message);
    } catch (error) {
      // 请求已发出但结果无法确认，不得自动重发。
      return { state: "unknown", error: messageOf(error) };
    }

    return receiptOutcome(receipt);
  }

  /** 执行失败时向目标聊天发送包含标题与错误的提示。 */
  async #notifyFailure(job: ScheduledJob, error: string): Promise<void> {
    const adapter = this.#adapterFor(job.botId);

    if (adapter === undefined) {
      return;
    }

    const target = parseDeliveryTarget({
      botId: job.botId,
      channel: job.channel,
      tenantOrDomain: job.tenantOrDomain,
      chatId: job.chatId,
      ...(job.threadId === undefined ? {} : { threadId: job.threadId }),
    });
    const message: OutboundMessage = {
      target,
      blocks: [
        {
          kind: "text",
          text: `任务「${job.title}」执行失败：${error}`,
          format: adapter.capabilities.markdown ? "markdown" : "plain",
        },
      ],
    };

    assertOutboundSupported(message, adapter.capabilities);
    await adapter.send(message);
  }

  #scheduleTimer(): void {
    this.#clearTimer();

    if (!this.#started) {
      return;
    }

    const earliest = this.#state.scheduledJobs.earliestNextRunAt();

    if (earliest === undefined) {
      return;
    }

    const dueInMs = Date.parse(earliest) - this.#now().getTime();
    // 并发位已满时短暂等待，避免立即唤醒形成忙循环。
    const delay =
      dueInMs <= 0 && this.#active.size >= this.#config.maxConcurrentRuns
        ? BUSY_RETRY_MS
        : Math.min(Math.max(dueInMs, 0), MAX_TIMER_MS);

    const timer = setTimeout(() => {
      this.#timer = undefined;
      this.wake();
    }, delay);
    // 定时器不保持进程存活。
    timer.unref();
    this.#timer = timer;
  }

  #clearTimer(): void {
    if (this.#timer !== undefined) {
      clearTimeout(this.#timer);
      this.#timer = undefined;
    }
  }
}

function receiptOutcome(receipt: DeliveryReceipt): DeliveryOutcome {
  if (receipt.status === "delivered") {
    return { state: "succeeded", messageId: receipt.platformMessageId };
  }

  const error = [receipt.error?.code, receipt.error?.message]
    .filter((part) => part !== undefined && part !== "")
    .join(" ");

  if (receipt.status === "unknown") {
    return {
      state: "unknown",
      ...(receipt.platformMessageId === undefined ? {} : { messageId: receipt.platformMessageId }),
      ...(error === "" ? {} : { error }),
    };
  }

  return { state: "failed", ...(error === "" ? {} : { error }) };
}

/** 命令失败的说明：退出码与标准错误摘要。 */
function describeCommandFailure(error: unknown): string {
  if (typeof error !== "object" || error === null) {
    return messageOf(error);
  }

  const record = error as { code?: unknown; stderr?: unknown; message?: unknown };
  const stderr = typeof record.stderr === "string" ? summarizeStderr(record.stderr) : "";
  const code = typeof record.code === "number" ? `退出码 ${record.code}` : "命令执行失败";

  return stderr === "" ? code : `${code}：${stderr}`;
}

function summarizeStderr(stderr: string): string {
  return stderr.trim().split("\n").slice(0, STDERR_LINES).join("\n").slice(0, STDERR_CHARS);
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * 把任务结果包装成卡片：首个标题行做卡片标题，其余正文作为 Markdown 正文。
 * 正文没有标题行时用任务标题。
 */
function cardBlockOf(job: ScheduledJob, text: string): CardBlock {
  const trimmed = text.trim();
  const lines = trimmed.split("\n");
  const heading = /^#{1,6}\s+(.+)$/.exec(lines[0]?.trim() ?? "");
  const title = (heading?.[1]?.trim() ?? job.title).slice(0, 128);
  const body = (heading === null ? trimmed : lines.slice(1).join("\n")).trim();

  return {
    kind: "card",
    title,
    markdown: body === "" ? trimmed : body,
  };
}
