import { AsyncLocalStorage } from "node:async_hooks";
import { mkdir, readFile, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { lock } from "proper-lockfile";
import { writeFileAtomic } from "./atomic.ts";
import { ConfigError } from "./errors.ts";
import { parseConfigText, parseConfigValue } from "./loader.ts";
import {
  type ConfigMigrationReport,
  CURRENT_CONFIG_VERSION,
  configVersionOf,
  migrateConfigData,
  versionTooHighError,
} from "./migrate.ts";
import { defaultPiImConfig, type PiImConfig, parsePiImConfig } from "./schema.ts";

const CONFIG_FILE_MODE = 0o600;
const BACKUP_MODE = 0o600;

/** 配置加载结果。发生迁移时附带版本与备份路径。 */
export interface ConfigLoadResult {
  config: PiImConfig;
  migration?: ConfigMigrationReport;
}

/** 配置文件的原子写入。写前校验 Schema，写后保持 `0600`。 */
export async function writePiImConfigAtomic(path: string, config: PiImConfig): Promise<void> {
  const validated = parsePiImConfig(config);
  await writeFileAtomic(path, `${JSON.stringify(validated, null, 2)}\n`, CONFIG_FILE_MODE);
}

/**
 * 读取配置并在需要时迁移。版本等于当前版本时直接校验；
 * 低于当前版本时在配置锁内备份并原子写回；高于当前版本直接拒绝；
 * 迁移失败时删除本次备份并保留原文件。
 */
export async function loadPiImConfigMigrating(path: string): Promise<ConfigLoadResult> {
  const raw = await readFile(path);
  const text = raw.toString("utf8");
  const data = parseJsonText(text, path);
  const version = configVersionOf(data, path);

  if (version === CURRENT_CONFIG_VERSION) {
    return { config: parseConfigText(text, path) };
  }

  if (version > CURRENT_CONFIG_VERSION) {
    throw versionTooHighError(version, path);
  }

  return withDataDirLock(dirname(path), async () => {
    // 拿到锁后重新读取，避免其他进程刚完成迁移时重复备份。
    const currentRaw = await readFile(path);
    const currentText = currentRaw.toString("utf8");
    const currentData = parseJsonText(currentText, path);
    const currentVersion = configVersionOf(currentData, path);

    if (currentVersion === CURRENT_CONFIG_VERSION) {
      return { config: parseConfigText(currentText, path) };
    }

    if (currentVersion > CURRENT_CONFIG_VERSION) {
      throw versionTooHighError(currentVersion, path);
    }

    const backupPath = `${path}.bak-${new Date().toISOString()}`;
    await writeFileAtomic(backupPath, currentRaw, BACKUP_MODE);

    try {
      const { data: migrated } = migrateConfigData(currentData, path);
      const config = parseMigrated(migrated, path, currentVersion);
      await writePiImConfigAtomic(path, config);

      return {
        config,
        migration: {
          fromVersion: currentVersion,
          toVersion: CURRENT_CONFIG_VERSION,
          backupPath,
        },
      };
    } catch (error) {
      // 迁移失败不留备份与半写文件。
      await rm(backupPath, { force: true });
      throw error;
    }
  });
}

/**
 * 读取配置。配置文件不存在时返回默认配置，
 * 让空目录中的首次配置可以直接通过命令完成。
 */
export async function readPiImConfigOrDefault(path: string): Promise<PiImConfig> {
  try {
    const { config } = await loadPiImConfigMigrating(path);

    return config;
  } catch (error) {
    if (isMissingPath(error)) {
      return defaultPiImConfig();
    }

    throw error;
  }
}

/** 读取现有定义并在内存中解析旧版本，供等待用户确认的操作使用。 */
export async function previewPiImConfig(path: string): Promise<PiImConfig> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    if (isMissingPath(error)) {
      return defaultPiImConfig();
    }
    throw error;
  }

  const { data } = migrateConfigData(parseJsonText(text, path), path);
  return parseConfigValue(data, path);
}

/** 当前异步调用链已持有的数据目录锁。 */
const heldLocks = new AsyncLocalStorage<ReadonlySet<string>>();

/** 串行化同一数据目录的配置修改。进程异常退出后，锁可在过期后回收。 */
export async function withDataDirLock<T>(dataDir: string, work: () => Promise<T>): Promise<T> {
  // 只有同一调用链的嵌套才能跳过锁；并发调用必须各自排队。
  if (heldLocks.getStore()?.has(dataDir) === true) {
    return work();
  }

  await mkdir(dataDir, { recursive: true, mode: 0o700 });

  const release = await lock(dataDir, {
    lockfilePath: join(dataDir, ".config.lock"),
    retries: { retries: 6, minTimeout: 50, maxTimeout: 1000 },
  });
  const acquired = new Set(heldLocks.getStore() ?? []);
  acquired.add(dataDir);

  try {
    return await heldLocks.run(acquired, work);
  } finally {
    await release();
  }
}

export function isMissingPath(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT";
}

function parseJsonText(text: string, path: string): unknown {
  try {
    return JSON.parse(text);
  } catch (error) {
    throw new ConfigError("配置文件不是合法 JSON", path, { cause: error });
  }
}

function parseMigrated(data: unknown, path: string, fromVersion: number): PiImConfig {
  try {
    return parseConfigValue(data, path);
  } catch (error) {
    throw new ConfigError(
      `配置迁移结果不合法（版本 ${fromVersion} → ${CURRENT_CONFIG_VERSION}）：${messageOf(error)}`,
      path,
      { cause: error },
    );
  }
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
