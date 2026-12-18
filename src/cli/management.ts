import { mkdir } from "node:fs/promises";
import {
  CREDENTIALS_SCHEMA_VERSION,
  type CredentialsFile,
  readCredentialsFile,
  writeCredentialsFile,
} from "../core/config/credentials.ts";
import { ConfigError } from "../core/config/errors.ts";
import { type PiImPaths, resolveWorkspacePath } from "../core/config/paths.ts";
import { parsePiImConfig } from "../core/config/schema.ts";
import {
  isMissingPath,
  readPiImConfigOrDefault,
  withDataDirLock,
  writePiImConfigAtomic,
} from "../core/config/store.ts";
import type { ChannelOnboarding, ChannelOnboardingResult } from "../core/contracts/channel.ts";
import { defaultAccessPolicy, parseBot } from "../core/domain/bot.ts";
import type { PersonaPreset } from "../core/domain/persona.ts";
import { PersonaError } from "../core/persona/errors.ts";
import { loadPersonas, readPersonaDefinition } from "../core/persona/loader.ts";
import { deletePersonaFile, personaFilePath, writePersonaFile } from "../core/persona/store.ts";

export interface MutationResult {
  action: string;
  id: string;
  configPath?: string;
  filePath?: string;
  credentialsPath?: string;
}

/** 读取现有凭据文件。缺失时返回空结构，已有文件仍按 `0600` 权限校验。 */
export async function readCredentialsOrEmpty(path: string): Promise<CredentialsFile> {
  try {
    return await readCredentialsFile(path);
  } catch (error) {
    if (isMissingPath(error)) {
      return { schemaVersion: CREDENTIALS_SCHEMA_VERSION, credentials: {} };
    }

    throw error;
  }
}

export interface RegisteredBotInput {
  onboarding: ChannelOnboarding;
  id: string;
  name: string;
  personaId: string;
  workspace?: string;
  registration: ChannelOnboardingResult;
  signal: AbortSignal;
}

export const DEFAULT_PERSONA: PersonaPreset = {
  id: "default",
  name: "Pi 助手",
  systemPrompt: "你是 Pi 助手。请根据聊天中的需求提供清楚、准确的帮助。",
};

/**
 * 扫码结果写入凭据、人格与配置。人格目录为空时创建 `default`，
 * 凭据写盘后配置写入失败时保留已写入的凭据。
 */
export async function addRegisteredBot(
  paths: PiImPaths,
  input: RegisteredBotInput,
): Promise<MutationResult> {
  const access = defaultAccessPolicy();
  access.admins.push(input.registration.scanUserOpenId);
  access.directUsers.push(input.registration.scanUserOpenId);
  const now = new Date().toISOString();
  const bot = parseBot({
    id: input.id,
    name: input.name,
    channel: input.onboarding.channel,
    credentialRef: `onboarding-${input.id}`,
    personaId: input.personaId,
    workspace: resolveWorkspacePath(input.workspace ?? paths.defaultWorkspace),
    access,
    busyStrategy: "queue",
    enabled: true,
    createdAt: now,
    updatedAt: now,
  });

  return withDataDirLock(paths.dataDir, async () => {
    input.signal.throwIfAborted();

    const config = await readPiImConfigOrDefault(paths.configPath);

    if (config.bots.some((candidate) => candidate.id === bot.id)) {
      throw new ConfigError(`Bot 已存在：${bot.id}`);
    }

    const next = parsePiImConfig({ ...config, bots: [...config.bots, bot] });

    await mkdir(bot.workspace, { recursive: true, mode: 0o700 });
    await saveOnboardingCredentials(paths, bot.credentialRef, input.registration.credentials);
    input.signal.throwIfAborted();

    let personaPath: string | undefined;

    try {
      const personas = await loadPersonas(paths.personasDir);

      if (personas.size === 0) {
        personaPath = await writePersonaFile(paths.personasDir, DEFAULT_PERSONA);
      } else if (!personas.has(bot.personaId)) {
        throw new PersonaError(
          personaFilePath(paths.personasDir, bot.personaId),
          `引用了不存在的人格 ${bot.personaId}`,
        );
      }

      await writePiImConfigAtomic(paths.configPath, next);
    } catch (error) {
      throw new ConfigError(
        `凭据已写入 ${paths.credentialsPath}${personaPath === undefined ? "" : `，人格已写入 ${personaPath}`}，Bot 配置未写入：${error instanceof Error ? error.message : String(error)}`,
        paths.configPath,
        { cause: error },
      );
    }

    return {
      action: "bot_added",
      id: bot.id,
      configPath: paths.configPath,
      credentialsPath: paths.credentialsPath,
      ...(personaPath === undefined ? {} : { filePath: personaPath }),
    };
  });
}

/** 把扫码得到的凭据写入凭据文件的同名引用。 */
async function saveOnboardingCredentials(
  paths: PiImPaths,
  credentialRef: string,
  entry: ChannelOnboardingResult["credentials"],
): Promise<void> {
  const credentials = await readCredentialsOrEmpty(paths.credentialsPath);
  await writeCredentialsFile(paths.credentialsPath, {
    ...credentials,
    credentials: { ...credentials.credentials, [credentialRef]: entry },
  });
}

/** 找出凭据属于同一个平台应用的已有 Bot。 */
export async function findBoundBotId(
  paths: PiImPaths,
  onboarding: ChannelOnboarding,
  applicationId: string,
): Promise<string | undefined> {
  const config = await readPiImConfigOrDefault(paths.configPath);
  const credentials = await readCredentialsOrEmpty(paths.credentialsPath);

  for (const bot of config.bots) {
    const entry = credentials.credentials[bot.credentialRef];

    if (entry === undefined) continue;

    if (onboarding.applicationIdOf(entry) === applicationId) {
      return bot.id;
    }
  }

  return undefined;
}

export interface RebindBotInput {
  id: string;
  onboarding: ChannelOnboarding;
  registration: ChannelOnboardingResult;
}

/**
 * 扫码重绑：把本次扫码得到的凭据写到已有 Bot 的凭据引用上，
 * 并把扫码人补进管理员与私聊白名单。
 */
export async function rebindOnboardedBot(
  paths: PiImPaths,
  input: RebindBotInput,
): Promise<MutationResult> {
  return withDataDirLock(paths.dataDir, async () => {
    const config = await readPiImConfigOrDefault(paths.configPath);
    const current = config.bots.find((bot) => bot.id === input.id);

    if (current === undefined) {
      throw new ConfigError(`Bot 不存在：${input.id}`);
    }

    const credentials = await readCredentialsOrEmpty(paths.credentialsPath);
    const entry = credentials.credentials[current.credentialRef];
    const boundApplicationId =
      entry === undefined ? undefined : input.onboarding.applicationIdOf(entry);

    if (boundApplicationId !== input.registration.applicationId) {
      throw new ConfigError(
        `Bot ${current.id} 的凭据与本次扫码的应用不一致`,
        paths.credentialsPath,
      );
    }

    const scanUserOpenId = input.registration.scanUserOpenId;
    const updated = parseBot({
      ...current,
      access: {
        ...current.access,
        admins: includeSender(current.access.admins, scanUserOpenId),
        directUsers: includeSender(current.access.directUsers, scanUserOpenId),
      },
      updatedAt: new Date().toISOString(),
    });

    await writeCredentialsFile(paths.credentialsPath, {
      ...credentials,
      credentials: {
        ...credentials.credentials,
        [updated.credentialRef]: input.registration.credentials,
      },
    });
    await writePiImConfigAtomic(paths.configPath, {
      ...config,
      bots: config.bots.map((bot) => (bot.id === updated.id ? updated : bot)),
    });

    return {
      action: "bot_rebound",
      id: updated.id,
      configPath: paths.configPath,
      credentialsPath: paths.credentialsPath,
    };
  });
}

/** 把发送者加入白名单，已存在时保持原样。 */
function includeSender(senders: readonly string[], senderId: string): string[] {
  return senders.includes(senderId) ? [...senders] : [...senders, senderId];
}

/** 移除 Bot。只删除配置，保留凭据与历史数据。 */
export async function removeBot(paths: PiImPaths, id: string): Promise<MutationResult> {
  return withDataDirLock(paths.dataDir, async () => {
    const config = await readPiImConfigOrDefault(paths.configPath);
    const bots = config.bots.filter((bot) => bot.id !== id);

    if (bots.length === config.bots.length) {
      throw new ConfigError(`Bot 不存在：${id}`);
    }

    await writePiImConfigAtomic(paths.configPath, { ...config, bots });

    return { action: "bot_removed", id, configPath: paths.configPath };
  });
}

export interface CreatePersonaInput {
  definitionPath: string;
}

/** 按 Frontmatter 的 ID 创建人格。 */
export async function createPersona(
  paths: PiImPaths,
  input: CreatePersonaInput,
): Promise<MutationResult> {
  const preset = await readPersonaDefinition(input.definitionPath);

  return withDataDirLock(paths.dataDir, async () => {
    const personas = await loadPersonas(paths.personasDir);

    if (personas.has(preset.id)) {
      throw new PersonaError(
        personaFilePath(paths.personasDir, preset.id),
        `人格已存在：${preset.id}`,
      );
    }

    const filePath = await writePersonaFile(paths.personasDir, preset);

    return { action: "persona_created", id: preset.id, filePath };
  });
}

export interface UpdatePersonaInput {
  id: string;
  definitionPath: string;
}

/** 更新人格。要求定义中的 ID 与目标一致。 */
export async function updatePersona(
  paths: PiImPaths,
  input: UpdatePersonaInput,
): Promise<MutationResult> {
  const preset = await readPersonaDefinition(input.definitionPath);

  if (preset.id !== input.id) {
    throw new PersonaError(
      input.definitionPath,
      `Frontmatter ID ${preset.id} 与目标 ${input.id} 不一致`,
    );
  }

  return withDataDirLock(paths.dataDir, async () => {
    const personas = await loadPersonas(paths.personasDir);

    if (!personas.has(input.id)) {
      throw new PersonaError(
        personaFilePath(paths.personasDir, input.id),
        `人格不存在：${input.id}`,
      );
    }

    const filePath = await writePersonaFile(paths.personasDir, preset);

    return { action: "persona_updated", id: preset.id, filePath };
  });
}

/** 删除人格。仍被 Bot 引用时拒绝。 */
export async function removePersona(paths: PiImPaths, id: string): Promise<MutationResult> {
  return withDataDirLock(paths.dataDir, async () => {
    const config = await readPiImConfigOrDefault(paths.configPath);
    const referencing = config.bots.filter((bot) => bot.personaId === id);

    if (referencing.length > 0) {
      throw new PersonaError(
        personaFilePath(paths.personasDir, id),
        `仍被 Bot 引用：${referencing.map((bot) => bot.id).join("，")}`,
      );
    }

    const removed = await deletePersonaFile(paths.personasDir, id);

    if (!removed) {
      throw new PersonaError(personaFilePath(paths.personasDir, id), `人格不存在：${id}`);
    }

    return { action: "persona_removed", id };
  });
}
