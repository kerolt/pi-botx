import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  assertOwnedOrAbsent,
  assertUnitMatchesAgentDir,
  parseJournalJson,
} from "../../src/cli/systemd/service.ts";
import { classifyUnit, parseShowOutput } from "../../src/cli/systemd/systemctl.js";
import {
  assertPrintable,
  escapeSystemdValue,
  escapeUnitPath,
  OWNERSHIP_MARKER,
  ownershipOf,
  renderExecStart,
  renderUnit,
  unitHasNotifyExitHook,
  unitPaths,
  unitUsesAgentDirectory,
} from "../../src/cli/systemd/unit.ts";

let root: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "pi-im-unit-"));
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

function verifyUnit(unitPath: string): Promise<{ code: number; stderr: string }> {
  return new Promise((resolve) => {
    execFile(
      "systemd-analyze",
      ["--user", "verify", unitPath],
      { encoding: "utf8" },
      (error, _stdout, stderr) => {
        resolve({ code: error === null ? 0 : 1, stderr });
      },
    );
  });
}

describe("单元生成", () => {
  it("包含归属标记、重启配置与默认目标", () => {
    const content = renderUnit({
      agentDir: "/home/tester/.pi/agent",
      homeDir: "/home/tester",
      nodeExecutable: "/usr/bin/node",
      cliEntry: "/opt/pi-im/dist/cli/index.js",
    });

    expect(content).toContain(`${OWNERSHIP_MARKER}`);
    expect(content).toContain("WorkingDirectory=/home/tester");
    expect(content).toContain('Environment="PI_CODING_AGENT_DIR=/home/tester/.pi/agent"');
    expect(content).toContain("UnsetEnvironment=PI_IM_DATA_DIR");
    expect(content).toContain("ExecStart=/usr/bin/node /opt/pi-im/dist/cli/index.js run");
    expect(content).toContain(
      "ExecStopPost=-/usr/bin/node /opt/pi-im/dist/cli/index.js notify-exit",
    );
    expect(unitHasNotifyExitHook(content)).toBe(true);
    expect(unitHasNotifyExitHook("[Service]\nExecStart=/usr/bin/node cli.js run\n")).toBe(false);
    expect(content).toContain("Restart=always");
    expect(content).toContain("RestartSec=5");
    expect(content).toContain("NoNewPrivileges=true");
    expect(content).toContain("WantedBy=default.target");
    expect(ownershipOf(content)).toBe("pimo");
  });

  it("转义含空格的路径与参数", () => {
    expect(escapeSystemdValue("/tmp/plain")).toBe("/tmp/plain");
    expect(escapeSystemdValue("/tmp/with space")).toBe('"/tmp/with space"');
    expect(escapeSystemdValue('/tmp/with "quote"')).toBe('"/tmp/with \\"quote\\""');
    expect(escapeUnitPath("/tmp/with space")).toBe("/tmp/with space");
    expect(escapeUnitPath("/tmp/trailing space ")).toBe("/tmp/trailing space /.");
    expect(renderExecStart(["/usr/bin/node", "/opt/pi im/cli.js", "run"])).toBe(
      '/usr/bin/node "/opt/pi im/cli.js" run',
    );
  });

  it("转义 systemd 展开字符", () => {
    expect(escapeUnitPath("/tmp/100%/dir")).toBe("/tmp/100%%/dir");
    expect(escapeSystemdValue("50%", { exec: true })).toBe('"50%%"');
    expect(escapeSystemdValue("$HOME", { exec: true })).toBe('"$$HOME"');
    expect(renderExecStart(["/usr/bin/node", "/opt/a%b/c$d.js", "run"])).toBe(
      '/usr/bin/node "/opt/a%%b/c$$d.js" run',
    );
  });

  it("拒绝带控制字符的值", () => {
    expect(() => assertPrintable("line\nbreak", "参数")).toThrow("控制字符");
    expect(() => escapeUnitPath("tab\there")).toThrow("控制字符");
  });

  it("归属标记使用注释形式并可读回", () => {
    expect(ownershipOf(`${OWNERSHIP_MARKER}\n`)).toBe("pimo");
    expect(ownershipOf("# X-Pimo-Managed=other\n")).toBe("other");
    expect(ownershipOf("X-Pimo-Managed=pimo\n")).toBe("pimo");
    expect(ownershipOf("Description=无标记\n")).toBeUndefined();
  });

  it("检查包含展开字符的 agent directory", () => {
    const agentDir = "/home/tester/agent 50% $HOME";
    const content = renderUnit({
      agentDir,
      homeDir: "/home/tester",
      nodeExecutable: "/usr/bin/node",
      cliEntry: "/opt/pi-im/dist/cli/index.js",
    });

    expect(unitUsesAgentDirectory(content, agentDir)).toBe(true);
    expect(unitUsesAgentDirectory(content, "/home/tester/agent")).toBe(false);
    expect(() => assertUnitMatchesAgentDir(content, agentDir)).not.toThrow();
  });

  it("生成的单元通过 systemd-analyze --user verify", async () => {
    const agentDir = join(root, "agent dir with space");
    const content = renderUnit({
      agentDir,
      homeDir: join(root, "home dir"),
      nodeExecutable: process.execPath,
      cliEntry: join(root, "cli index.js"),
    });
    const paths = unitPaths(process.env, root, "pi-im-verify-test.service");

    await writeFile(paths.unitPath, content, "utf8");

    const result = await verifyUnit(paths.unitPath);

    expect(result.code).toBe(0);
    expect(result.stderr).toBe("");
  });

  it("生成的单元带展开字符也能通过 verify", async () => {
    const agentDir = join(root, "agent 50% dir $HOME");
    const content = renderUnit({
      agentDir,
      homeDir: join(root, "home 100% $HOME"),
      nodeExecutable: process.execPath,
      cliEntry: join(root, "cli 5% $X.js"),
    });
    const paths = unitPaths(process.env, root, "pi-im-verify-escape.service");

    await writeFile(paths.unitPath, content, "utf8");

    const result = await verifyUnit(paths.unitPath);

    expect(result.code).toBe(0);
    expect(result.stderr).toBe("");
  });

  it("拒绝覆盖不含归属标记的已有单元", async () => {
    const unitPath = join(root, "pi-im.service");
    await writeFile(unitPath, "[Unit]\nDescription=别人的服务\n", "utf8");

    await expect(assertOwnedOrAbsent(unitPath)).rejects.toThrow("不属于本项目");
  });

  it("拒绝通过符号链接读取归属标记", async () => {
    const target = join(root, "outside.service");
    const link = join(root, "pi-im.service");
    await writeFile(target, `[Unit]\n${OWNERSHIP_MARKER}\n`, "utf8");
    await symlink(target, link);

    await expect(assertOwnedOrAbsent(link)).rejects.toThrow("符号链接");
  });

  it("允许覆盖带归属标记的单元", async () => {
    const unitPath = join(root, "pi-im.service");
    await writeFile(unitPath, `[Unit]\n${OWNERSHIP_MARKER}\n`, "utf8");

    await expect(assertOwnedOrAbsent(unitPath)).resolves.toBeUndefined();
  });

  it("覆盖后单元内容完整可读", async () => {
    const unitPath = join(root, "pi-im.service");
    await writeFile(unitPath, `[Unit]\n${OWNERSHIP_MARKER}\n`, "utf8");

    await assertOwnedOrAbsent(unitPath);
    await writeFile(unitPath, "[Unit]\nDescription=updated\n", "utf8");

    expect(await readFile(unitPath, "utf8")).toContain("Description=updated");
  });

  it("数据目录必须与单元声明一致", () => {
    const content = renderUnit({
      agentDir: "/home/tester/agent",
      homeDir: "/home/tester",
      nodeExecutable: "/usr/bin/node",
      cliEntry: "/opt/pi-im/dist/cli/index.js",
    });

    expect(() => assertUnitMatchesAgentDir(content, "/home/tester/agent")).not.toThrow();
    expect(() => assertUnitMatchesAgentDir(content, "/home/other/agent")).toThrow(
      "Pi 共享目录与单元不一致",
    );
  });
});

describe("systemctl 输出解析", () => {
  it("解析 show 的键值输出", () => {
    const properties = parseShowOutput(
      [
        "LoadState=loaded",
        "ActiveState=active",
        "SubState=running",
        "UnitFileState=enabled",
        "ExecMainPID=4242",
        "ExecMainStartTimestamp=Thu 2026-12-03 08:30:00 UTC",
      ].join("\n"),
    );

    expect(properties).toMatchObject({
      LoadState: "loaded",
      ActiveState: "active",
      ExecMainPID: "4242",
    });
  });

  it("区分未安装、运行、停止与失败", () => {
    expect(
      classifyUnit({
        loadState: "not-found",
        activeState: "inactive",
        subState: "dead",
        unitFileState: "",
      }),
    ).toBe("not_installed");

    expect(
      classifyUnit({
        loadState: "loaded",
        activeState: "active",
        subState: "running",
        unitFileState: "enabled",
      }),
    ).toBe("running");

    expect(
      classifyUnit({
        loadState: "loaded",
        activeState: "inactive",
        subState: "dead",
        unitFileState: "enabled",
      }),
    ).toBe("stopped");

    expect(
      classifyUnit({
        loadState: "loaded",
        activeState: "failed",
        subState: "failed",
        unitFileState: "enabled",
      }),
    ).toBe("failed");
  });

  it("解析 journald JSON 记录", () => {
    const entries = parseJournalJson(
      [
        JSON.stringify({
          __REALTIME_TIMESTAMP: "1764800000000000",
          PRIORITY: "6",
          MESSAGE: "pi-im 已启动",
        }),
        JSON.stringify({
          __REALTIME_TIMESTAMP: "1764800001000000",
          PRIORITY: "3",
          MESSAGE: "channel failed",
        }),
      ].join("\n"),
    );

    expect(entries).toEqual([
      { time: "2025-12-03T22:13:20.000Z", priority: "6", message: "pi-im 已启动" },
      { time: "2025-12-03T22:13:21.000Z", priority: "3", message: "channel failed" },
    ]);
  });
});
