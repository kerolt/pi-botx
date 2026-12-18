import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ConfigError } from "../../src/core/config/errors.ts";
import { loadPiImConfig } from "../../src/core/config/loader.ts";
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

async function writeConfig(value: unknown): Promise<void> {
  await writeFile(configPath, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

describe("loadPiImConfig", () => {
  it("读取并校验配置文件", async () => {
    const config = { schemaVersion: 1, runtime: { maxConcurrentTurns: 2 }, bots: [botConfig] };
    await writeConfig(config);

    await expect(loadPiImConfig(configPath)).resolves.toEqual(config);
  });

  it("拒绝语法错误的 JSON", async () => {
    await writeFile(configPath, '{ "schemaVersion": 1, }', "utf8");

    await expect(loadPiImConfig(configPath)).rejects.toThrow("配置文件不是合法 JSON");
    await expect(loadPiImConfig(configPath)).rejects.toBeInstanceOf(ConfigError);
  });

  it("拒绝 Schema 不匹配的配置", async () => {
    await writeConfig({ schemaVersion: 2, runtime: { maxConcurrentTurns: 2 }, bots: [] });

    await expect(loadPiImConfig(configPath)).rejects.toThrow("配置文件校验失败");
  });

  it("在错误信息中带上配置文件路径", async () => {
    await writeConfig({ schemaVersion: 1 });

    await expect(loadPiImConfig(configPath)).rejects.toThrow(configPath);
  });

  it("拒绝重复的 Bot ID", async () => {
    await writeConfig({
      schemaVersion: 1,
      runtime: { maxConcurrentTurns: 2 },
      bots: [botConfig, { ...botConfig, name: "另一个机器人" }],
    });

    await expect(loadPiImConfig(configPath)).rejects.toThrow("Bot ID 重复：support-bot");
  });

  it("缺失文件时直接失败", async () => {
    await expect(loadPiImConfig(join(directory, "missing.json"))).rejects.toThrow();
  });
});
