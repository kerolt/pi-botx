import { readdir, readFile, stat, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ConfigError } from "../../src/core/config/errors.ts";
import {
  CURRENT_CONFIG_VERSION,
  configVersionOf,
  migrateConfigData,
} from "../../src/core/config/migrate.ts";
import { defaultPiImConfig } from "../../src/core/config/schema.ts";
import {
  loadPiImConfigMigrating,
  readPiImConfigOrDefault,
  withDataDirLock,
} from "../../src/core/config/store.ts";
import { botConfig } from "./fixtures.ts";
import { createTempDir, removeTempDir } from "./temp.ts";

let directory: string;
let configPath: string;

beforeEach(async () => {
  directory = await createTempDir();
  configPath = join(directory, "config.json");
});

afterEach(async () => {
  await removeTempDir(directory);
});

async function writeRaw(text: string): Promise<void> {
  await writeFile(configPath, text, "utf8");
}

async function backupFiles(): Promise<string[]> {
  const entries = await readdir(directory);

  return entries.filter((entry) => entry.startsWith("config.json.bak-"));
}

describe("配置迁移", () => {
  it("无版本且缺少 runtime 时补齐版本、默认并发数并保留其他字段", async () => {
    const original = {
      bots: [{ ...botConfig, access: { ...botConfig.access }, model: { ...botConfig.model } }],
    };
    const raw = `${JSON.stringify(original, null, 2)}\n`;
    await writeRaw(raw);

    const result = await loadPiImConfigMigrating(configPath);

    expect(result.config.schemaVersion).toBe(CURRENT_CONFIG_VERSION);
    expect(result.config.runtime).toEqual(defaultPiImConfig().runtime);
    expect(result.config.bots).toEqual(original.bots);
    expect(result.migration).toMatchObject({
      fromVersion: 0,
      toVersion: CURRENT_CONFIG_VERSION,
    });

    const backups = await backupFiles();
    expect(backups).toHaveLength(1);

    const backupPath = result.migration?.backupPath ?? "";
    expect(basename(backupPath)).toBe(backups[0]);
    expect(await readFile(backupPath, "utf8")).toBe(raw);
    expect((await stat(backupPath)).mode & 0o777).toBe(0o600);
    expect((await stat(configPath)).mode & 0o777).toBe(0o600);

    const migrated = JSON.parse(await readFile(configPath, "utf8")) as Record<string, unknown>;
    expect(migrated.bots).toEqual(original.bots);
    expect(migrated.runtime).toEqual(defaultPiImConfig().runtime);
  });

  it("已是当前版本时不创建备份", async () => {
    const config = {
      schemaVersion: CURRENT_CONFIG_VERSION,
      runtime: { maxConcurrentTurns: 2 },
      bots: [botConfig],
    };
    await writeRaw(`${JSON.stringify(config, null, 2)}\n`);

    const result = await loadPiImConfigMigrating(configPath);

    expect(result.config).toEqual(config);
    expect(result.migration).toBeUndefined();
    expect(await backupFiles()).toEqual([]);
  });

  it("版本高于当前版本时报错且文件不变", async () => {
    const raw = `${JSON.stringify({ schemaVersion: CURRENT_CONFIG_VERSION + 1, runtime: { maxConcurrentTurns: 2 }, bots: [] }, null, 2)}\n`;
    await writeRaw(raw);

    const error = await loadPiImConfigMigrating(configPath).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(ConfigError);
    expect((error as Error).message).toContain(String(CURRENT_CONFIG_VERSION + 1));
    expect((error as Error).message).toContain(String(CURRENT_CONFIG_VERSION));
    expect(await readFile(configPath, "utf8")).toBe(raw);
    expect(await backupFiles()).toEqual([]);
  });

  it("非法 JSON 报错且不留临时文件", async () => {
    const raw = '{ "bots": [ }';
    await writeRaw(raw);

    await expect(loadPiImConfigMigrating(configPath)).rejects.toBeInstanceOf(ConfigError);
    expect(await readFile(configPath, "utf8")).toBe(raw);
    expect(await readdir(directory)).toEqual(["config.json"]);
  });

  it("迁移结果仍不合法时报错、文件不变且不留备份", async () => {
    const raw = `${JSON.stringify({ bots: "not-an-array" }, null, 2)}\n`;
    await writeRaw(raw);

    const error = await loadPiImConfigMigrating(configPath).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(ConfigError);
    expect((error as Error).message).toContain(`版本 0 → ${CURRENT_CONFIG_VERSION}`);
    expect(await readFile(configPath, "utf8")).toBe(raw);
    expect(await readdir(directory)).toEqual(["config.json"]);
  });

  it("首次运行没有配置文件时返回默认配置且不创建文件", async () => {
    const config = await readPiImConfigOrDefault(configPath);

    expect(config).toEqual(defaultPiImConfig());
    expect(await readdir(directory)).toEqual([]);
  });

  it("并发迁移只产生一份备份", async () => {
    await writeRaw(`${JSON.stringify({ bots: [botConfig] }, null, 2)}\n`);

    const [first, second] = await Promise.all([
      loadPiImConfigMigrating(configPath),
      loadPiImConfigMigrating(configPath),
    ]);

    expect(first.config.schemaVersion).toBe(CURRENT_CONFIG_VERSION);
    expect(second.config.schemaVersion).toBe(CURRENT_CONFIG_VERSION);
    expect(await backupFiles()).toHaveLength(1);
  });

  it("迁移与写配置共用同一把锁文件", async () => {
    await writeRaw(`${JSON.stringify({ bots: [botConfig] }, null, 2)}\n`);

    await withDataDirLock(directory, async () => {
      // 持锁期间锁文件存在。
      expect(await readdir(directory)).toContain(".config.lock");

      // 同一进程内嵌套调用迁移不会死锁，且完成迁移。
      const result = await loadPiImConfigMigrating(configPath);
      expect(result.migration?.fromVersion).toBe(0);
    });

    expect(await backupFiles()).toHaveLength(1);
  });
});

describe("迁移函数", () => {
  it("缺失版本视为 0", () => {
    expect(configVersionOf({ bots: [] })).toBe(0);
  });

  it("非法版本字段报错", () => {
    expect(() => configVersionOf({ schemaVersion: "1" })).toThrow(ConfigError);
    expect(() => configVersionOf(null)).toThrow("根节点必须是对象");
  });

  it("0 → 1 保留已有 runtime", () => {
    const { data, fromVersion } = migrateConfigData({
      runtime: { maxConcurrentTurns: 8 },
      bots: [],
    });

    expect(fromVersion).toBe(0);
    expect(data).toEqual({ schemaVersion: 1, runtime: { maxConcurrentTurns: 8 }, bots: [] });
  });

  it("高于当前版本直接拒绝", () => {
    expect(() => migrateConfigData({ schemaVersion: CURRENT_CONFIG_VERSION + 1 })).toThrow(
      "高于当前支持的版本",
    );
  });
});
