import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  readPackageVersion,
  type UpgradeReport,
  upgradeCommand,
  upgradeResultLines,
} from "../../src/cli/commands/upgrade.ts";
import type { CliIo } from "../../src/cli/io.ts";
import { resolvePiImPaths } from "../../src/core/config/paths.ts";
import { botConfig } from "../config/fixtures.ts";
import { createTempDir, removeTempDir } from "../config/temp.ts";

let directory: string;
let agentDir: string;
let paths: ReturnType<typeof resolvePiImPaths>;

beforeEach(async () => {
  directory = await createTempDir();
  agentDir = join(directory, "agent");
  paths = resolvePiImPaths({ PI_CODING_AGENT_DIR: agentDir });
});

afterEach(async () => {
  await removeTempDir(directory);
});

function captureIo(): { io: CliIo; stdout: string[]; stderr: string[] } {
  const stdout: string[] = [];
  const stderr: string[] = [];

  return {
    io: {
      stdout: (text) => {
        stdout.push(text);
      },
      stderr: (text) => {
        stderr.push(text);
      },
    },
    stdout,
    stderr,
  };
}

describe("升级结果输出", () => {
  it("用旧版本到新版本的形式报告，并带重启结果", () => {
    const report: UpgradeReport = {
      previousVersion: "0.4.0",
      command: "npm install --global @kerolt/pi-botx@latest",
      dryRun: false,
      serviceInstalled: true,
      willRestart: true,
      newVersion: "0.5.0",
      restarted: true,
    };

    expect(upgradeResultLines(report)).toEqual(["版本已更新：v0.4.0 -> v0.5.0", "已重启用户服务"]);
  });

  it("未安装服务时说明跳过重启", () => {
    const report: UpgradeReport = {
      previousVersion: "0.4.0",
      command: "npm install --global @kerolt/pi-botx@latest",
      dryRun: false,
      serviceInstalled: false,
      willRestart: false,
      newVersion: "0.5.0",
      restarted: false,
    };

    expect(upgradeResultLines(report)).toEqual([
      "版本已更新：v0.4.0 -> v0.5.0",
      "未安装用户服务，跳过重启",
    ]);
  });
});

describe("pi-botx upgrade --dry-run", () => {
  it("非 JSON 输出升级命令与重启计划", async () => {
    const { io, stdout } = captureIo();

    await upgradeCommand({ paths, json: false, dryRun: true, io });

    const text = stdout.join("\n");
    expect(text).toContain("npm install --global @kerolt/pi-botx@latest");
    expect(text).toMatch(/未安装用户服务，跳过重启|将会重启已安装的用户服务/);
  });

  it("JSON 输出只包含结果对象", async () => {
    const { io, stdout, stderr } = captureIo();

    await upgradeCommand({ paths, json: true, dryRun: true, io });

    expect(stderr).toEqual([]);
    const report = JSON.parse(stdout.join("\n")) as UpgradeReport;
    expect(report).toEqual({
      previousVersion: await readPackageVersion(),
      command: "npm install --global @kerolt/pi-botx@latest",
      dryRun: true,
      serviceInstalled: report.serviceInstalled,
      willRestart: report.serviceInstalled,
      note: report.serviceInstalled ? "将重启已安装的用户服务" : "未安装用户服务，跳过重启",
    });
  });

  it("旧版本配置在 dry-run 过程中完全不变", async () => {
    const configPath = join(paths.dataDir, "config.json");
    const raw = `${JSON.stringify({ bots: [botConfig] }, null, 2)}\n`;

    await mkdir(paths.dataDir, { recursive: true, mode: 0o700 });
    await writeFile(configPath, raw, "utf8");

    const { io } = captureIo();
    await upgradeCommand({ paths, json: true, dryRun: true, io });

    expect(await readFile(configPath, "utf8")).toBe(raw);
    expect((await readdir(paths.dataDir)).sort()).toEqual(["config.json"]);
  });
});
