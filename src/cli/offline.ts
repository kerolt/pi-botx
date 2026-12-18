import type { CredentialsFile } from "../core/config/credentials.ts";
import type { PiImPaths } from "../core/config/paths.ts";
import { readPiImConfigOrDefault } from "../core/config/store.ts";
import type {
  BotDetail,
  BotSummary,
  PersonaPreset,
  PersonaSummary,
} from "../core/control/types.ts";
import type { Bot } from "../core/domain/bot.ts";
import { loadPersonas } from "../core/persona/loader.ts";
import { readCredentialsOrEmpty } from "./management.ts";

/**
 * 离线读取持久配置。控制服务未运行时，
 * list/show 仍能在启动前核验首次配置。
 */
export async function listBotsFromDisk(paths: PiImPaths): Promise<BotSummary[]> {
  const config = await readPiImConfigOrDefault(paths.configPath);
  const credentials = await readCredentialsOrEmpty(paths.credentialsPath);

  return config.bots.map((bot) => botSummary(bot, credentials));
}

export async function getBotFromDisk(paths: PiImPaths, id: string): Promise<BotDetail> {
  const config = await readPiImConfigOrDefault(paths.configPath);
  const bot = config.bots.find((candidate) => candidate.id === id);

  if (bot === undefined) {
    throw new Error(`Bot 不存在：${id}`);
  }

  const credentials = await readCredentialsOrEmpty(paths.credentialsPath);

  return {
    ...botSummary(bot, credentials),
    workspace: bot.workspace,
    busyStrategy: bot.busyStrategy,
    ...(bot.cards === undefined ? {} : { cards: bot.cards }),
    ...(bot.streaming === undefined ? {} : { streaming: bot.streaming }),
    access: bot.access,
  };
}

export async function listPersonasFromDisk(paths: PiImPaths): Promise<PersonaSummary[]> {
  const personas = await loadPersonas(paths.personasDir);

  return [...personas.values()].map((persona) => ({
    id: persona.id,
    name: persona.name,
    ...(persona.description === undefined ? {} : { description: persona.description }),
  }));
}

export async function getPersonaFromDisk(paths: PiImPaths, id: string): Promise<PersonaPreset> {
  const personas = await loadPersonas(paths.personasDir);
  const persona = personas.get(id);

  if (persona === undefined) {
    throw new Error(`PersonaPreset 不存在：${id}`);
  }

  return persona;
}

function botSummary(bot: Bot, credentials: CredentialsFile): BotSummary {
  return {
    id: bot.id,
    name: bot.name,
    channel: bot.channel,
    enabled: bot.enabled,
    personaId: bot.personaId,
    credentialRef: bot.credentialRef,
    hasCredential: credentials.credentials[bot.credentialRef] !== undefined,
    ...(bot.model === undefined ? {} : { model: bot.model }),
  };
}
