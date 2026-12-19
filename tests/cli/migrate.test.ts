import { mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { CliIo } from "../../src/cli/io.ts";
import {
  type GlobalPackageManager,
  LEGACY_PACKAGE_NAME,
  type MigrateOptions,
  migrateService,
} from "../../src/cli/systemd/migrate.ts";
import { serviceInstall } from "../../src/cli/systemd/service.ts";
import type { CommandResult, SystemdRunner } from "../../src/cli/systemd/systemctl.ts";
import {
  LEGACY_OWNERSHIP_KEY,
  LEGACY_UNIT_NAME,
  OWNERSHIP_MARKER,
  UNIT_NAME,
} from "../../src/cli/systemd/unit.ts";
import { resolvePiImPaths } from "../../src/core/config/paths.ts";

interface UnitState {
  loadState: string;
  activeState: string;
  subState: string;
  unitFileState: string;
  fragmentPath?: string;
}

interface FakeSystemd {
  run: SystemdRunner;
  calls: string[][];
  setUnit(name: string, state: UnitState): void;
  failOn(predicate: (args: readonly string[]) => boolean): void;
}

let root: string;
let agentDir: string;
let stdout: string[];
let stderr: string[];
let io: CliIo;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "pi-botx-migrate-"));
  agentDir = join(root, "agent");
  stdout = [];
  stderr = [];
  io = {
    stdout: (text) => stdout.push(text),
    stderr: (text) => stderr.push(text),
  };
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

function ok(stdout: string): CommandResult {
  return { code: 0, stdout, stderr: "" };
}

function createSystemd(newUnitPath: string): FakeSystemd {
  const units = new Map<string, UnitState>();
  const calls: string[][] = [];
  let failure: ((args: readonly string[]) => boolean) | undefined;

  const run: SystemdRunner = async (args) => {
    calls.push([...args]);

    if (failure?.(args) === true) {
      return { code: 1, stdout: "", stderr: "模拟失败" };
    }

    const [action, unit] = args;

    if (action === "show-environment" || action === "daemon-reload") {
      return ok("");
    }

    if (action === "show" && unit !== undefined) {
      const state = units.get(unit) ?? {
        loadState: "not-found",
        activeState: "inactive",
        subState: "dead",
        unitFileState: "",
      };

      const lines = [
        `LoadState=${state.loadState}`,
        `ActiveState=${state.activeState}`,
        `SubState=${state.subState}`,
        `UnitFileState=${state.unitFileState}`,
        "ExecMainPID=0",
        "ExecMainStartTimestamp=",
        ...(state.fragmentPath === undefined ? [] : [`FragmentPath=${state.fragmentPath}`]),
      ];

      return ok(lines.join("\n"));
    }

    if (action === "stop" && unit !== undefined) {
      const state = units.get(unit);

      if (state !== undefined) {
        state.activeState = "inactive";
        state.subState = "dead";
      }

      return ok("");
    }

    if (action === "disable" && unit !== undefined) {
      const state = units.get(unit);

      if (state !== undefined) {
        state.unitFileState = "disabled";
      }

      return ok("");
    }

    if (action === "enable" && unit !== undefined) {
      const state = units.get(unit);

      if (state !== undefined) {
        state.unitFileState = "enabled";
      }

      return ok("");
    }

    if (action === "start" && unit !== undefined) {
      units.set(unit, {
        loadState: "loaded",
        activeState: "active",
        subState: "running",
        unitFileState: "enabled",
        fragmentPath: newUnitPath,
      });

      return ok("");
    }

    throw new Error(`未预期的 systemctl 参数：${args.join(" ")}`);
  };

  return {
    run,
    calls,
    setUnit(name, state) {
      units.set(name, state);
    },
    failOn(predicate) {
      failure = predicate;
    },
  };
}

interface FakePackages {
  manager: GlobalPackageManager;
  calls: string[];
  setInstalled(value: boolean): void;
}

function createPackages(initial: boolean): FakePackages {
  let installed = initial;
  const calls: string[] = [];

  return {
    manager: {
      installed: async () => installed,
      uninstall: async (name, cliIo) => {
        calls.push(name);
        cliIo.stderr(`removing ${name}`);
        installed = false;
      },
    },
    calls,
    setInstalled(value) {
      installed = value;
    },
  };
}

function legacyUnitContent(marker: string, agent: string): string {
  return [
    "[Unit]",
    marker,
    "Description=Pi IM gateway",
    "",
    "[Service]",
    `Environment="PI_CODING_AGENT_DIR=${agent}"`,
    "",
  ].join("\n");
}

function options(
  systemd: FakeSystemd,
  packages: FakePackages,
  overrides: Partial<MigrateOptions> = {},
): MigrateOptions {
  return {
    paths: resolvePiImPaths({ PI_CODING_AGENT_DIR: agentDir }),
    json: false,
    io,
    unitDir: root,
    homeDir: root,
    nodeExecutable: "/usr/bin/node",
    cliEntry: "/opt/pi-botx/dist/cli/index.js",
    interactive: true,
    confirm: async () => true,
    systemctl: systemd.run,
    packages: packages.manager,
    findCommand: async () => undefined,
    ...overrides,
  };
}

describe("从 pi-im 迁移", () => {
  it("移除带标记的旧单元、卸载旧包并安装新服务", async () => {
    const legacyPath = join(root, LEGACY_UNIT_NAME);
    const newUnitPath = join(root, UNIT_NAME);
    await writeFile(
      legacyPath,
      legacyUnitContent(`# ${LEGACY_OWNERSHIP_KEY}=pi-im`, agentDir),
      "utf8",
    );

    const systemd = createSystemd(newUnitPath);
    systemd.setUnit(LEGACY_UNIT_NAME, {
      loadState: "loaded",
      activeState: "active",
      subState: "running",
      unitFileState: "enabled",
      fragmentPath: legacyPath,
    });
    const packages = createPackages(true);

    const report = await migrateService(options(systemd, packages));

    expect(report).toMatchObject({
      action: "migrated",
      legacyUnit: "removed",
      legacyPackage: "removed",
      unit: UNIT_NAME,
      state: "running",
      dataPath: join(agentDir, "im"),
    });
    await expect(readFile(legacyPath, "utf8")).rejects.toThrow();
    expect(await readFile(newUnitPath, "utf8")).toContain(OWNERSHIP_MARKER);
    expect(packages.calls).toEqual([LEGACY_PACKAGE_NAME]);
    expect(systemd.calls).toContainEqual(["stop", LEGACY_UNIT_NAME]);
    expect(systemd.calls).toContainEqual(["disable", LEGACY_UNIT_NAME]);
    expect(systemd.calls).toContainEqual(["daemon-reload"]);
    expect(systemd.calls).toContainEqual(["enable", UNIT_NAME]);
    expect(systemd.calls).toContainEqual(["start", UNIT_NAME]);
  });

  it("旧单元缺少归属标记时直接报错且不卸载旧包", async () => {
    const legacyPath = join(root, LEGACY_UNIT_NAME);
    await writeFile(legacyPath, legacyUnitContent("Description=别人的服务", agentDir), "utf8");

    const systemd = createSystemd(join(root, UNIT_NAME));
    const packages = createPackages(true);

    await expect(migrateService(options(systemd, packages))).rejects.toThrow("不属于本项目");
    expect(await readFile(legacyPath, "utf8")).toContain("别人的服务");
    expect(packages.calls).toEqual([]);
    expect(systemd.calls).not.toContainEqual(["start", UNIT_NAME]);
  });

  it("旧单元是符号链接时拒绝并保留目标文件", async () => {
    const target = join(root, "outside.service");
    const legacyPath = join(root, LEGACY_UNIT_NAME);
    await writeFile(target, legacyUnitContent(`# ${LEGACY_OWNERSHIP_KEY}=pi-im`, agentDir), "utf8");
    await symlink(target, legacyPath);

    const systemd = createSystemd(join(root, UNIT_NAME));
    const packages = createPackages(false);

    await expect(migrateService(options(systemd, packages))).rejects.toThrow("符号链接");
    expect(await readFile(target, "utf8")).toContain(LEGACY_OWNERSHIP_KEY);
    expect(systemd.calls).not.toContainEqual(["start", UNIT_NAME]);
  });

  it("旧包未安装时跳过卸载并安装新服务", async () => {
    const newUnitPath = join(root, UNIT_NAME);
    const systemd = createSystemd(newUnitPath);
    const packages = createPackages(false);

    const report = await migrateService(options(systemd, packages));

    expect(report).toMatchObject({
      action: "migrated",
      legacyUnit: "absent",
      legacyPackage: "absent",
    });
    expect(packages.calls).toEqual([]);
    expect(systemd.calls).not.toContainEqual(["stop", LEGACY_UNIT_NAME]);
    expect(await readFile(newUnitPath, "utf8")).toContain(OWNERSHIP_MARKER);
  });

  it("新单元不带本项目管理标记时拒绝覆盖", async () => {
    const newUnitPath = join(root, UNIT_NAME);
    await writeFile(newUnitPath, "[Unit]\nDescription=别人的服务\n", "utf8");

    const systemd = createSystemd(newUnitPath);
    const packages = createPackages(false);

    await expect(migrateService(options(systemd, packages))).rejects.toThrow("不属于本项目");
    expect(await readFile(newUnitPath, "utf8")).toContain("别人的服务");
    expect(systemd.calls).not.toContainEqual(["start", UNIT_NAME]);
  });

  it("用户取消时不产生副作用", async () => {
    const legacyPath = join(root, LEGACY_UNIT_NAME);
    await writeFile(
      legacyPath,
      legacyUnitContent(`# ${LEGACY_OWNERSHIP_KEY}=pi-im`, agentDir),
      "utf8",
    );

    const systemd = createSystemd(join(root, UNIT_NAME));
    const packages = createPackages(true);

    const report = await migrateService(options(systemd, packages, { confirm: async () => false }));

    expect(report).toEqual({ action: "cancelled" });
    expect(await readFile(legacyPath, "utf8")).toContain(LEGACY_OWNERSHIP_KEY);
    expect(packages.calls).toEqual([]);
    expect(systemd.calls.every((args) => args[0] === "show-environment")).toBe(true);
  });

  it("非交互环境直接退出", async () => {
    const systemd = createSystemd(join(root, UNIT_NAME));
    const packages = createPackages(true);

    await expect(
      migrateService(options(systemd, packages, { interactive: false })),
    ).rejects.toThrow("migrate 只支持交互式运行");
    expect(packages.calls).toEqual([]);
  });

  it("重复执行时跳过已完成步骤", async () => {
    const newUnitPath = join(root, UNIT_NAME);
    const systemd = createSystemd(newUnitPath);
    systemd.setUnit(UNIT_NAME, {
      loadState: "loaded",
      activeState: "active",
      subState: "running",
      unitFileState: "enabled",
      fragmentPath: newUnitPath,
    });
    const packages = createPackages(false);

    const report = await migrateService(options(systemd, packages));

    expect(report).toMatchObject({
      action: "migrated",
      legacyUnit: "absent",
      legacyPackage: "absent",
    });
    expect(systemd.calls).not.toContainEqual(["stop", LEGACY_UNIT_NAME]);
    expect(systemd.calls).not.toContainEqual(["disable", LEGACY_UNIT_NAME]);
    expect(systemd.calls).toContainEqual(["enable", UNIT_NAME]);
    expect(packages.calls).toEqual([]);
  });

  it("systemctl stop 失败时直接退出且不继续后续步骤", async () => {
    const legacyPath = join(root, LEGACY_UNIT_NAME);
    const newUnitPath = join(root, UNIT_NAME);
    await writeFile(
      legacyPath,
      legacyUnitContent(`# ${LEGACY_OWNERSHIP_KEY}=pi-im`, agentDir),
      "utf8",
    );

    const systemd = createSystemd(newUnitPath);
    systemd.setUnit(LEGACY_UNIT_NAME, {
      loadState: "loaded",
      activeState: "active",
      subState: "running",
      unitFileState: "enabled",
      fragmentPath: legacyPath,
    });
    systemd.failOn((args) => args[0] === "stop");
    const packages = createPackages(true);

    await expect(migrateService(options(systemd, packages))).rejects.toThrow("systemctl stop 失败");
    expect(await readFile(legacyPath, "utf8")).toContain(LEGACY_OWNERSHIP_KEY);
    expect(packages.calls).toEqual([]);
    await expect(readFile(newUnitPath, "utf8")).rejects.toThrow();
  });

  it("旧包卸载后旧命令仍存在时报告错误", async () => {
    const newUnitPath = join(root, UNIT_NAME);
    const systemd = createSystemd(newUnitPath);
    const packages = createPackages(true);

    await expect(
      migrateService(
        options(systemd, packages, { findCommand: async () => "/usr/local/bin/pi-im" }),
      ),
    ).rejects.toThrow("旧命令 pi-im 仍然存在");
    await expect(readFile(newUnitPath, "utf8")).rejects.toThrow();
  });

  it("旧服务存在时安装新单元直接报错并提示迁移", async () => {
    await writeFile(
      join(root, LEGACY_UNIT_NAME),
      legacyUnitContent(`# ${LEGACY_OWNERSHIP_KEY}=pi-im`, agentDir),
      "utf8",
    );
    const systemd = createSystemd(join(root, UNIT_NAME));

    await expect(
      serviceInstall({
        paths: resolvePiImPaths({ PI_CODING_AGENT_DIR: agentDir }),
        json: false,
        io,
        unitDir: root,
        homeDir: root,
        nodeExecutable: "/usr/bin/node",
        cliEntry: "/opt/pi-botx/dist/cli/index.js",
        systemctl: systemd.run,
      }),
    ).rejects.toThrow("请先运行 pi-botx migrate");
  });
});
