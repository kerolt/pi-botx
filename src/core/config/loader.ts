import { readFile } from "node:fs/promises";
import { ConfigError } from "./errors.ts";
import { type PiImConfig, parsePiImConfig } from "./schema.ts";

/**
 * 读取并校验配置 JSON。缺失文件、语法错误、Schema 不匹配和重复 Bot ID
 * 都在读取位置直接抛出 ConfigError。这里不做版本迁移，
 * 迁移由 `loadPiImConfigMigrating` 在持有配置锁时完成。
 */
export async function loadPiImConfig(path: string): Promise<PiImConfig> {
  const text = await readFile(path, "utf8");

  return parseConfigText(text, path);
}

/** 解析并校验配置文本。 */
export function parseConfigText(text: string, path: string): PiImConfig {
  let data: unknown;

  try {
    data = JSON.parse(text);
  } catch (error) {
    throw new ConfigError("配置文件不是合法 JSON", path, { cause: error });
  }

  return parseConfigValue(data, path);
}

/** 校验已解析的配置值。 */
export function parseConfigValue(data: unknown, path: string): PiImConfig {
  let config: PiImConfig;

  try {
    config = parsePiImConfig(data);
  } catch (error) {
    throw new ConfigError("配置文件校验失败", path, { cause: error });
  }

  assertUniqueBotIds(config);

  return config;
}

function assertUniqueBotIds(config: PiImConfig): void {
  const seen = new Set<string>();

  for (const bot of config.bots) {
    if (seen.has(bot.id)) {
      throw new ConfigError(`Bot ID 重复：${bot.id}`);
    }
    seen.add(bot.id);
  }
}
