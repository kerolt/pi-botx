import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import type { SendResponse } from "../../core/control/send.ts";
import { CliError, controlRequest, isControlUnavailable } from "../client.ts";
import { printJson } from "../io.ts";
import { type ControlCommandOptions, printFields } from "./common.ts";

export interface SendCommandOptions extends ControlCommandOptions {
  bot: string;
  chat: string;
  thread?: string;
  tenant?: string;
  text?: string;
  textFile?: string;
  images: readonly string[];
  files: readonly string[];
}

const MAX_ATTACHMENTS = 10;

/** 通过控制服务主动发送消息。CLI 不建渠道连接，也不读磁盘配置。 */
export async function sendCommand(options: SendCommandOptions): Promise<void> {
  const body = await buildSendRequestBody(options);
  let response: SendResponse;

  try {
    response = await controlRequest<SendResponse>(options.socketPath, "/v1/send", {
      method: "POST",
      body,
    });
  } catch (error) {
    if (isControlUnavailable(error)) {
      throw new CliError(
        `控制服务未运行（${options.socketPath}），请先启动服务：pi-botx start 或 pi-botx run`,
        { code: "control_unavailable" },
      );
    }

    throw error;
  }

  if (options.json) {
    printJson(options.io, response);
    return;
  }

  printFields(options.io, [
    ["消息 ID", response.messageId],
    ["Bot", response.target.botId],
    ["聊天", response.target.chatId],
    ["话题", response.target.threadId],
  ]);
}

/** 按 CLI 参数组装请求体，参数冲突与缺失在这里直接拒绝。 */
export async function buildSendRequestBody(options: SendCommandOptions): Promise<unknown> {
  if (options.text !== undefined && options.textFile !== undefined) {
    throw new CliError("--text 与 --text-file 只能使用一个");
  }

  if (options.bot.trim() === "" || options.chat.trim() === "") {
    throw new CliError("必须提供 --bot 与 --chat");
  }

  const text =
    options.textFile === undefined ? options.text : await readFile(options.textFile, "utf8");
  const attachments = [
    ...options.images.map((path) => ({ kind: "image", path: resolve(path) })),
    ...options.files.map((path) => ({ kind: "file", path: resolve(path) })),
  ];

  if (attachments.length > MAX_ATTACHMENTS) {
    throw new CliError(`附件最多 ${MAX_ATTACHMENTS} 个`);
  }

  const normalizedText = text === undefined || text === "" ? undefined : text;

  if (normalizedText === undefined && attachments.length === 0) {
    throw new CliError("必须提供 --text、--text-file 或至少一个附件");
  }

  return {
    botId: options.bot,
    chatId: options.chat,
    ...(options.thread === undefined ? {} : { threadId: options.thread }),
    ...(options.tenant === undefined ? {} : { tenantOrDomain: options.tenant }),
    ...(normalizedText === undefined ? {} : { text: normalizedText }),
    ...(attachments.length === 0 ? {} : { attachments }),
  };
}
