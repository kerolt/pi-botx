import type { SessionSummary } from "../../core/control/types.ts";
import type { SessionBindingSummary } from "../../core/gateway/session-binding.ts";
import { formatDisplayTimestamp } from "../../core/time.ts";
import { CliError, controlRequest, isControlUnavailable } from "../client.ts";
import { printJson } from "../io.ts";
import { type ControlCommandOptions, displayTargetKey, printFields } from "./common.ts";

export interface SessionBindOptions extends ControlCommandOptions {
  bot: string;
  chat: string;
  thread?: string;
  tenant?: string;
  sessionFile: string;
}

/** 绑定已有会话文件。控制服务未运行时直接报错，不回落磁盘。 */
export async function sessionBindCommand(options: SessionBindOptions): Promise<void> {
  const summary = await postSession<SessionBindingSummary>(options, "/v1/sessions/bind", {
    botId: options.bot,
    chatId: options.chat,
    ...(options.thread === undefined ? {} : { threadId: options.thread }),
    ...(options.tenant === undefined ? {} : { tenantOrDomain: options.tenant }),
    sessionFile: options.sessionFile,
  });

  printBinding(options, summary, "已绑定会话");
}

export interface SessionUnbindOptions extends ControlCommandOptions {
  bot: string;
  chat: string;
  thread?: string;
  tenant?: string;
}

/** 解除会话绑定；绑定不存在时控制接口返回 404。 */
export async function sessionUnbindCommand(options: SessionUnbindOptions): Promise<void> {
  const summary = await postSession<SessionBindingSummary>(options, "/v1/sessions/unbind", {
    botId: options.bot,
    chatId: options.chat,
    ...(options.thread === undefined ? {} : { threadId: options.thread }),
    ...(options.tenant === undefined ? {} : { tenantOrDomain: options.tenant }),
  });

  printBinding(options, summary, "已解除会话绑定");
}

async function postSession<T>(
  options: ControlCommandOptions,
  path: string,
  body: unknown,
): Promise<T> {
  try {
    return await controlRequest<T>(options.socketPath, path, { method: "POST", body });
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

function printBinding(
  options: ControlCommandOptions,
  summary: SessionBindingSummary,
  headline: string,
): void {
  if (options.json) {
    printJson(options.io, summary);
    return;
  }

  options.io.stdout(headline);
  printFields(options.io, [
    ["目标键", displayTargetKey(summary.targetKey)],
    ["Bot", summary.botId],
    ["聊天", summary.chatId],
    ["话题", summary.threadId],
    ["人格", summary.personaId],
    ["会话文件", summary.sessionFile],
    ["工作区", summary.workspace],
  ]);
}

export async function sessionListCommand(options: ControlCommandOptions): Promise<void> {
  const sessions = await controlRequest<SessionSummary[]>(options.socketPath, "/v1/sessions");

  if (options.json) {
    printJson(options.io, sessions);
    return;
  }

  if (sessions.length === 0) {
    options.io.stdout("没有会话绑定");
    return;
  }

  for (const session of sessions) {
    options.io.stdout(
      `${displayTargetKey(session.targetKey)}\t${session.personaId}\t${session.workspace}\t${session.sessionFile}`,
    );
  }
}

export interface SessionShowOptions extends ControlCommandOptions {
  id: string;
}

export async function sessionShowCommand(options: SessionShowOptions): Promise<void> {
  const sessions = await controlRequest<SessionSummary[]>(options.socketPath, "/v1/sessions");
  const session = sessions.find((candidate) => candidate.targetKey === options.id);

  if (session === undefined) {
    throw new CliError(`会话绑定不存在：${options.id}`);
  }

  if (options.json) {
    printJson(options.io, session);
    return;
  }

  printFields(options.io, [
    ["目标键", displayTargetKey(session.targetKey)],
    ["Bot", session.botId],
    ["渠道", session.channel],
    ["聊天", session.chatId],
    ["话题", session.threadId],
    ["人格", session.personaId],
    ["会话文件", session.sessionFile],
    ["工作区", session.workspace],
    ["创建时间", formatDisplayTimestamp(session.createdAt)],
    ["更新时间", formatDisplayTimestamp(session.updatedAt)],
  ]);
}
