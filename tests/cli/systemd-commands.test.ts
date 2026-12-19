import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { CliIo } from "../../src/cli/io.ts";
import {
  serviceControl,
  serviceLogs,
  serviceStatus,
  serviceUninstall,
} from "../../src/cli/systemd/service.ts";
import { resolvePiImPaths } from "../../src/core/config/paths.ts";

const MISSING_UNIT = "pi-im-test-missing-unit-9.service";

let root: string;
let io: CliIo;
let stdout: string[];

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "pi-im-systemd-"));
  stdout = [];
  io = {
    stdout: (text) => stdout.push(text),
    stderr: (text) => stdout.push(text),
  };
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

function options(unitName = MISSING_UNIT) {
  return {
    paths: resolvePiImPaths({ PI_CODING_AGENT_DIR: join(root, "agent") }),
    unitDir: root,
    unitName,
    json: true,
    io,
  };
}

describe("只读状态查询（真实 systemctl）", () => {
  it("不存在的单元报告未安装", async () => {
    const report = await serviceStatus(options());

    expect(report.installed).toBe(false);
    expect(report.state).toBe("not_installed");
    expect(report.unit).toBe(MISSING_UNIT);
  });

  it("未安装时 start 与 stop 直接报错", async () => {
    await expect(serviceControl("start", options())).rejects.toThrow("服务未安装");
    await expect(serviceControl("stop", options())).rejects.toThrow("服务未安装");
  });

  it("不存在单元的日志返回空结果", async () => {
    const report = await serviceLogs({ ...options(), lines: 5 });

    expect(report.unit).toBe(MISSING_UNIT);
    expect(report.entries).toEqual([]);
  });
});

describe("卸载的交互约束", () => {
  it("非交互环境在写入或删除前退出", async () => {
    const unitPath = join(root, MISSING_UNIT);
    await writeFile(unitPath, "[Unit]\nX-PiBotx-Managed=pi-botx\n", "utf8");

    await expect(serviceUninstall({ ...options(), interactive: false })).rejects.toThrow(
      "service uninstall 只支持交互式运行",
    );

    // 单元文件仍然存在，说明没有任何副作用。
    const { readFile } = await import("node:fs/promises");
    expect(await readFile(unitPath, "utf8")).toContain("X-PiBotx-Managed=pi-botx");
  });

  it("交互模式下遇到未安装服务也直接报错", async () => {
    await expect(serviceUninstall({ ...options(), interactive: true })).rejects.toThrow(
      "服务未安装",
    );
  });
});
