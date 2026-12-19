import { ConfigError } from "./errors.ts";
import { CONFIG_SCHEMA_VERSION, defaultPiImConfig } from "./schema.ts";

/** 程序支持的配置版本。 */
export const CURRENT_CONFIG_VERSION = CONFIG_SCHEMA_VERSION;

/** 一次成功迁移的结果报告。 */
export interface ConfigMigrationReport {
  fromVersion: number;
  toVersion: number;
  /** 同目录下带时间戳的备份文件。 */
  backupPath: string;
}

/** 一次迁移步骤，把数据从 `to - 1` 版本提升到 `to` 版本。 */
interface ConfigMigrationStep {
  to: number;
  migrate: (data: Record<string, unknown>) => Record<string, unknown>;
}

const MIGRATIONS: readonly ConfigMigrationStep[] = [
  {
    to: 1,
    migrate: (data) => {
      const { schemaVersion: _ignored, ...rest } = data;

      return {
        schemaVersion: 1,
        runtime: rest.runtime ?? defaultPiImConfig().runtime,
        ...rest,
      };
    },
  },
];

/** 读取配置版本。缺失视为 0，非法值直接报错。 */
export function configVersionOf(data: unknown, path?: string): number {
  if (typeof data !== "object" || data === null || Array.isArray(data)) {
    throw new ConfigError("配置文件根节点必须是对象", path);
  }

  const version = (data as Record<string, unknown>).schemaVersion;

  if (version === undefined) {
    return 0;
  }

  if (typeof version !== "number" || !Number.isInteger(version) || version < 0) {
    throw new ConfigError(`配置版本字段无效：${String(version)}`, path);
  }

  return version;
}

/**
 * 按版本顺序执行迁移函数，返回迁移后的原始数据。
 * 版本高于当前支持版本直接拒绝；迁移函数抛错时带上版本区间与原因。
 */
export function migrateConfigData(
  data: unknown,
  path?: string,
): { data: Record<string, unknown>; fromVersion: number } {
  const fromVersion = configVersionOf(data, path);

  if (fromVersion > CURRENT_CONFIG_VERSION) {
    throw versionTooHighError(fromVersion, path);
  }

  let current = data as Record<string, unknown>;
  let version = fromVersion;

  for (const step of MIGRATIONS) {
    if (step.to <= version) {
      continue;
    }

    try {
      current = step.migrate(current);
    } catch (error) {
      throw new ConfigError(
        `配置迁移失败（版本 ${version} → ${step.to}）：${messageOf(error)}`,
        path,
        { cause: error },
      );
    }

    version = step.to;
  }

  return { data: current, fromVersion };
}

/** 版本高于当前支持版本时的统一错误。 */
export function versionTooHighError(version: number, path?: string): ConfigError {
  return new ConfigError(
    `配置版本 ${version} 高于当前支持的版本 ${CURRENT_CONFIG_VERSION}，请升级 pi-botx`,
    path,
  );
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
