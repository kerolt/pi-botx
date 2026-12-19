import type { PiImPaths } from "../config/paths.ts";
import {
  readPiImConfigOrDefault,
  withDataDirLock,
  writePiImConfigAtomic,
} from "../config/store.ts";
import type { Bot, ModelRef } from "../domain/bot.ts";
import { GatewayError } from "./errors.ts";

export interface BotConfigRequest {
  paths: PiImPaths;
  botId: string;
}

export interface BotPersonaRequest extends BotConfigRequest {
  personaId: string;
}

export interface BotModelRequest extends BotConfigRequest {
  /** 省略时清除 Bot 的默认模型，新会话回到 Pi 默认模型。 */
  model: ModelRef | undefined;
}

export interface BotStreamingRequest extends BotConfigRequest {
  /** true 使用流式回复，false 整段发送。 */
  streaming: boolean;
}

/**
 * Bot 单字段配置写入：在 `withDataDirLock` 下读配置、替换目标 Bot、
 * 校验并原子写入。配置文件缺失或其中没有该 Bot 时直接报错，
 * 不凭内存快照补写。
 */
export async function updateBotConfig(
  request: BotConfigRequest,
  update: (bot: Bot) => Bot,
): Promise<Bot> {
  const { paths, botId } = request;

  return withDataDirLock(paths.dataDir, async () => {
    const config = await readPiImConfigOrDefault(paths.configPath);
    const index = config.bots.findIndex((bot) => bot.id === botId);
    const current = index >= 0 ? config.bots[index] : undefined;

    if (current === undefined) {
      throw new GatewayError(
        `配置文件 ${paths.configPath} 中没有 Bot ${botId}，请用 pi-botx service restart 重启服务后再试`,
      );
    }

    const updated = update(current);
    const bots = config.bots.map((bot, position) => (position === index ? updated : bot));

    await writePiImConfigAtomic(paths.configPath, { ...config, bots });

    return updated;
  });
}

/** 切换 Bot 的默认人格，返回写盘后的 Bot。 */
export async function persistBotPersona(request: BotPersonaRequest): Promise<Bot> {
  return updateBotConfig(request, (bot) => ({ ...bot, personaId: request.personaId }));
}

/** 切换或清除 Bot 的默认模型，返回写盘后的 Bot。 */
export async function persistBotModel(request: BotModelRequest): Promise<Bot> {
  const { model } = request;

  return updateBotConfig(request, (bot) => {
    if (model === undefined) {
      const cleared: Bot = { ...bot };
      delete cleared.model;

      return cleared;
    }

    return { ...bot, model };
  });
}

/** 切换 Bot 的流式开关，返回写盘后的 Bot。 */
export async function persistBotStreaming(request: BotStreamingRequest): Promise<Bot> {
  return updateBotConfig(request, (bot) => ({ ...bot, streaming: request.streaming }));
}
