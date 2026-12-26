import { readFile } from "node:fs/promises";
import type { JobDelivery, ScheduledJob, ScheduledJobRun } from "../../core/state/types.ts";
import { formatDisplayTimestamp, formatOptionalDisplayTimestamp } from "../../core/time.ts";
import { CliError, controlRequest, isControlUnavailable } from "../client.ts";
import { printJson } from "../io.ts";
import { type ControlCommandOptions, printFields } from "./common.ts";

export interface JobListOptions extends ControlCommandOptions {
  bot?: string;
}

export async function jobListCommand(options: JobListOptions): Promise<void> {
  const jobs = await jobRequest<ScheduledJob[]>(options, "GET", "/v1/jobs");
  const filtered =
    options.bot === undefined ? jobs : jobs.filter((job) => job.botId === options.bot);

  if (options.json) {
    printJson(options.io, filtered);
    return;
  }

  if (filtered.length === 0) {
    options.io.stdout("没有定时任务");
    return;
  }

  for (const job of filtered) {
    options.io.stdout(
      [
        job.id,
        job.status,
        job.kind,
        job.title,
        job.expression,
        job.timezone,
        formatOptionalDisplayTimestamp(job.nextRunAt, job.timezone) ?? "-",
      ].join("  "),
    );
  }
}

export interface JobShowOptions extends ControlCommandOptions {
  id: string;
}

export async function jobShowCommand(options: JobShowOptions): Promise<void> {
  const job = await jobRequest<ScheduledJob>(
    options,
    "GET",
    `/v1/jobs/${encodeURIComponent(options.id)}`,
  );

  if (options.json) {
    printJson(options.io, job);
    return;
  }

  printFields(options.io, [
    ["ID", job.id],
    ["标题", job.title],
    ["状态", job.status],
    ["类型", job.kind],
    ["Bot", job.botId],
    ["目标", `${job.channel} ${job.tenantOrDomain} ${job.chatId} ${job.threadId ?? "-"}`],
    ["日程", `${job.expression}（${job.timezone}）`],
    ["投递", job.delivery === "card" ? "卡片" : "Markdown 消息"],
    ["下次执行", formatOptionalDisplayTimestamp(job.nextRunAt, job.timezone)],
    ["最近执行", formatOptionalDisplayTimestamp(job.lastRunAt, job.timezone)],
    ["失败次数", String(job.failureCount)],
    ["模型", job.model],
    ["创建者", `${job.creatorName}（${job.creatorId}）`],
    ["prompt", job.prompt],
    ["command", job.command],
  ]);
}

export interface JobAddOptions extends ControlCommandOptions {
  bot: string;
  chat: string;
  thread?: string;
  tenant?: string;
  title: string;
  kind?: "agent" | "command";
  prompt?: string;
  promptFile?: string;
  command?: string;
  model?: string;
  expression: string;
  timezone?: string;
  catchUp?: number;
  delivery?: JobDelivery;
}

export async function jobAddCommand(options: JobAddOptions): Promise<void> {
  const prompt = await readPrompt(options.prompt, options.promptFile);
  const kind = options.kind ?? (prompt === undefined ? "command" : "agent");
  const job = await jobRequest<ScheduledJob>(options, "POST", "/v1/jobs", {
    botId: options.bot,
    chatId: options.chat,
    ...(options.thread === undefined ? {} : { threadId: options.thread }),
    ...(options.tenant === undefined ? {} : { tenantOrDomain: options.tenant }),
    title: options.title,
    kind,
    ...(prompt === undefined ? {} : { prompt }),
    ...(options.command === undefined ? {} : { command: options.command }),
    ...(options.model === undefined ? {} : { model: options.model }),
    expression: options.expression,
    ...(options.timezone === undefined ? {} : { timezone: options.timezone }),
    ...(options.catchUp === undefined ? {} : { catchUpMinutes: options.catchUp }),
    ...(options.delivery === undefined ? {} : { delivery: options.delivery }),
  });

  printJobResult(options, job, "已创建定时任务");
}

export interface JobUpdateOptions extends ControlCommandOptions {
  id: string;
  title?: string;
  prompt?: string;
  promptFile?: string;
  command?: string;
  model?: string;
  expression?: string;
  timezone?: string;
  catchUp?: number;
  delivery?: JobDelivery;
}

export async function jobUpdateCommand(options: JobUpdateOptions): Promise<void> {
  const prompt = await readPrompt(options.prompt, options.promptFile);
  const job = await jobRequest<ScheduledJob>(
    options,
    "POST",
    `/v1/jobs/${encodeURIComponent(options.id)}`,
    {
      ...(options.title === undefined ? {} : { title: options.title }),
      ...(prompt === undefined ? {} : { prompt }),
      ...(options.command === undefined ? {} : { command: options.command }),
      ...(options.model === undefined ? {} : { model: options.model }),
      ...(options.expression === undefined ? {} : { expression: options.expression }),
      ...(options.timezone === undefined ? {} : { timezone: options.timezone }),
      ...(options.catchUp === undefined ? {} : { catchUpMinutes: options.catchUp }),
      ...(options.delivery === undefined ? {} : { delivery: options.delivery }),
    },
  );

  printJobResult(options, job, "已更新定时任务");
}

export interface JobActionOptions extends ControlCommandOptions {
  id: string;
}

export async function jobRemoveCommand(options: JobActionOptions): Promise<void> {
  const result = await jobRequest<{ id: string }>(
    options,
    "POST",
    `/v1/jobs/${encodeURIComponent(options.id)}/remove`,
  );

  if (options.json) {
    printJson(options.io, result);
    return;
  }

  options.io.stdout(`已删除定时任务 ${result.id}`);
}

export async function jobPauseCommand(options: JobActionOptions): Promise<void> {
  const job = await jobRequest<ScheduledJob>(
    options,
    "POST",
    `/v1/jobs/${encodeURIComponent(options.id)}/pause`,
  );

  printJobResult(options, job, "已暂停定时任务");
}

export async function jobResumeCommand(options: JobActionOptions): Promise<void> {
  const job = await jobRequest<ScheduledJob>(
    options,
    "POST",
    `/v1/jobs/${encodeURIComponent(options.id)}/resume`,
  );

  printJobResult(options, job, "已恢复定时任务");
}

export async function jobRunCommand(options: JobActionOptions): Promise<void> {
  const run = await jobRequest<ScheduledJobRun>(
    options,
    "POST",
    `/v1/jobs/${encodeURIComponent(options.id)}/run`,
  );

  if (options.json) {
    printJson(options.io, run);
    return;
  }

  printFields(options.io, [
    ["运行状态", run.state],
    ["轮次", formatDisplayTimestamp(run.occurrenceAt)],
    ["消息 ID", run.messageId],
    ["错误", run.error],
    ["会话文件", run.sessionFile],
  ]);
}

export interface JobHistoryOptions extends ControlCommandOptions {
  id: string;
}

export async function jobHistoryCommand(options: JobHistoryOptions): Promise<void> {
  const runs = await jobRequest<ScheduledJobRun[]>(
    options,
    "GET",
    `/v1/jobs/${encodeURIComponent(options.id)}/runs`,
  );

  if (options.json) {
    printJson(options.io, runs);
    return;
  }

  if (runs.length === 0) {
    options.io.stdout("没有运行记录");
    return;
  }

  for (const run of runs) {
    options.io.stdout(
      [
        formatDisplayTimestamp(run.occurrenceAt),
        run.state,
        run.messageId ?? "-",
        run.error ?? "-",
        run.sessionFile ?? "-",
      ].join("  "),
    );
  }
}

async function readPrompt(
  text: string | undefined,
  file: string | undefined,
): Promise<string | undefined> {
  if (text !== undefined && file !== undefined) {
    throw new CliError("--prompt 与 --prompt-file 只能提供一个");
  }

  if (file === undefined) {
    return text;
  }

  return readFile(file, "utf8");
}

function printJobResult(options: JobCommandResultOptions, job: ScheduledJob, note: string): void {
  if (options.json) {
    printJson(options.io, job);
    return;
  }

  options.io.stdout(
    `${note} ${job.id}：${job.title}（${job.status}），下次执行 ${formatOptionalDisplayTimestamp(job.nextRunAt, job.timezone) ?? "无"}`,
  );
}

type JobCommandResultOptions = Pick<ControlCommandOptions, "io" | "json">;

async function jobRequest<T>(
  options: ControlCommandOptions,
  method: "GET" | "POST",
  path: string,
  body?: unknown,
): Promise<T> {
  try {
    return await controlRequest<T>(options.socketPath, path, {
      method,
      ...(body === undefined ? {} : { body }),
    });
  } catch (error) {
    if (isControlUnavailable(error)) {
      throw new CliError(
        `控制服务未运行（${options.socketPath}），请先启动服务：pimo start 或 pimo run`,
        { code: "control_unavailable" },
      );
    }

    throw error;
  }
}
