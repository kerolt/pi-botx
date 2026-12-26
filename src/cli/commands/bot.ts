import type { ChannelRuntimeStatus } from "../../core/channel/manager.ts";
import type { PiImPaths } from "../../core/config/paths.ts";
import type { ChannelProbeResult } from "../../core/contracts/channel.ts";
import type { BotDetail, BotSummary } from "../../core/control/types.ts";
import { formatDisplayTimestamp } from "../../core/time.ts";
import { CliError, controlRequest, isControlUnavailable } from "../client.ts";
import { printJson } from "../io.ts";
import { getBotFromDisk, listBotsFromDisk } from "../offline.ts";
import { type ControlCommandOptions, commandPanelSummary, printFields } from "./common.ts";

export interface BotListOptions extends ControlCommandOptions {
  paths: PiImPaths;
}

/**
 * 列出机器人。优先向运行中的网关查询；只有确认控制服务未运行时
 * 才读取磁盘配置，用于启动前核验。
 */
export async function botListCommand(options: BotListOptions): Promise<void> {
  const bots = await withFallback(
    () => controlRequest<BotSummary[]>(options.socketPath, "/v1/bots"),
    () => listBotsFromDisk(options.paths),
  );

  if (options.json) {
    printJson(options.io, bots);
    return;
  }

  if (bots.length === 0) {
    options.io.stdout("没有机器人");
    return;
  }

  for (const bot of bots) {
    const state = bot.enabled ? "启用" : "停用";
    const credential = bot.hasCredential ? "凭据已配置" : "凭据缺失";

    options.io.stdout(`${bot.id}\t${bot.channel}\t${state}\t${bot.personaId}\t${credential}`);
  }
}

export interface BotShowOptions extends BotListOptions {
  id: string;
}

export async function botShowCommand(options: BotShowOptions): Promise<void> {
  const bot = await withFallback(
    () =>
      controlRequest<BotDetail>(options.socketPath, `/v1/bots/${encodeURIComponent(options.id)}`),
    () => getBotFromDisk(options.paths, options.id),
  );

  if (options.json) {
    printJson(options.io, bot);
    return;
  }

  printFields(options.io, [
    ["ID", bot.id],
    ["名称", bot.name],
    ["渠道", bot.channel],
    ["状态", bot.enabled ? "启用" : "停用"],
    ["人格", bot.personaId],
    ["凭据引用", bot.credentialRef],
    ["凭据状态", bot.hasCredential ? "已配置" : "缺失"],
    ["工作区", bot.workspace],
    ["忙碌策略", bot.busyStrategy],
    ["卡片", bot.cards === false ? "停用" : "启用（渠道不支持时退为文本）"],
    ["流式", bot.streaming === false ? "停用（整段发送）" : "启用（单条卡片持续更新）"],
    ["模型", bot.model === undefined ? "Pi 默认" : `${bot.model.provider}/${bot.model.id}`],
  ]);
}

export interface BotConnectOptions extends ControlCommandOptions {
  id: string;
}

/** 运行期连接 Bot 渠道；控制服务未运行时直接报错。 */
export async function botConnectCommand(options: BotConnectOptions): Promise<void> {
  const status = await channelRequest<ChannelRuntimeStatus>(
    options,
    `/v1/bots/${encodeURIComponent(options.id)}/connect`,
  );

  printStatus(options, "已连接", status);
}

/** 运行期断开 Bot 渠道。 */
export async function botDisconnectCommand(options: BotConnectOptions): Promise<void> {
  const status = await channelRequest<ChannelRuntimeStatus>(
    options,
    `/v1/bots/${encodeURIComponent(options.id)}/disconnect`,
  );

  printStatus(options, "已断开", status);
}

/** 用真实凭据与网络检查 Bot；失败时抛出带平台原因的错误。 */
export async function botTestCommand(options: BotConnectOptions): Promise<void> {
  const result = await channelRequest<ChannelProbeResult>(
    options,
    `/v1/bots/${encodeURIComponent(options.id)}/test`,
  );

  if (options.json) {
    printJson(options.io, result);
    return;
  }

  options.io.stdout(`自检结果：${result.ok ? "可用" : "不可用"}`);
  options.io.stdout(`详情：${result.detail}`);
}

export interface BotStreamingOptions extends BotConnectOptions {
  paths: PiImPaths;
  /** true 开启流式，false 关闭。 */
  streaming: boolean;
}

/** 切换 Bot 的流式回复；写入配置并对运行中的网关即时生效。 */
export async function botStreamingCommand(options: BotStreamingOptions): Promise<void> {
  const bot = await channelRequest<BotDetail>(
    options,
    `/v1/bots/${encodeURIComponent(options.id)}/streaming`,
    { streaming: options.streaming },
  );

  if (options.json) {
    printJson(options.io, bot);
    return;
  }

  options.io.stdout(`流式回复：${bot.streaming === false ? "已关闭" : "已开启"}`);
  options.io.stdout("下一个回合生效，无需重启服务。");
}

async function channelRequest<T>(
  options: ControlCommandOptions,
  path: string,
  body: unknown = {},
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

function printStatus(
  options: ControlCommandOptions,
  headline: string,
  status: ChannelRuntimeStatus,
): void {
  if (options.json) {
    printJson(options.io, status);
    return;
  }

  options.io.stdout(headline);
  printFields(options.io, [
    ["Bot", status.botId],
    ["渠道", status.channel],
    ["状态", status.state],
    ["详情", status.detail],
    ["更新时间", formatDisplayTimestamp(status.updatedAt)],
  ]);

  const panel = commandPanelSummary(status);

  if (panel !== undefined) {
    options.io.stdout(`命令面板：${panel}`);
  }
}

async function withFallback<T>(online: () => Promise<T>, offline: () => Promise<T>): Promise<T> {
  try {
    return await online();
  } catch (error) {
    if (!isControlUnavailable(error)) {
      throw error;
    }

    return offline();
  }
}
