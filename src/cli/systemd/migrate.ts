import { execFile, spawn } from "node:child_process";
import { constants } from "node:fs";
import { access, lstat, rm } from "node:fs/promises";
import { delimiter, join } from "node:path";
import type { CliIo } from "../io.ts";
import {
  assertDefaultDataDir,
  assertUnitMatchesAgentDir,
  defaultConfirm,
  readOwnedFragment,
  type ServiceCommandOptions,
  serviceInstall,
} from "./service.ts";
import {
  assertSystemdAvailable,
  type CommandResult,
  queryUnit,
  type ServiceState,
  type SystemdRunner,
  systemctl,
} from "./systemctl.ts";
import {
  LEGACY_OWNER,
  LEGACY_OWNERSHIP_KEY,
  LEGACY_UNIT_NAME,
  resolveUnitDir,
  UNIT_NAME,
} from "./unit.ts";

export const LEGACY_PACKAGE_NAME = "@kerolt/pi-im";
export const LEGACY_COMMAND_NAME = "pi-im";

/** 全局包查询与卸载入口，默认调用真实 npm。 */
export interface GlobalPackageManager {
  installed(name: string): Promise<boolean>;
  uninstall(name: string, io: CliIo): Promise<void>;
}

export type CommandFinder = (command: string) => Promise<string | undefined>;

export interface MigrateOptions extends ServiceCommandOptions {
  packages?: GlobalPackageManager;
  findCommand?: CommandFinder;
}

export class MigrateError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MigrateError";
  }
}

export type MigrateReport =
  | { action: "cancelled" }
  | {
      action: "migrated";
      legacyUnit: "removed" | "absent";
      legacyPackage: "removed" | "absent";
      unit: string;
      unitPath: string;
      state: ServiceState;
      dataPath: string;
    };

/** 停止并移除旧服务、卸载旧全局包，再安装并启动新服务。 */
export async function migrateService(options: MigrateOptions): Promise<MigrateReport> {
  assertDefaultDataDir(options.paths);

  const interactive = options.interactive ?? process.stdin.isTTY === true;

  if (!interactive) {
    throw new MigrateError("migrate 只支持交互式运行");
  }

  const run = options.systemctl ?? systemctl;

  await assertSystemdAvailable(run);

  const confirm = options.confirm ?? defaultConfirm();
  const proceed = await confirm(
    `将停止并移除旧服务 ${LEGACY_UNIT_NAME}，卸载全局包 ${LEGACY_PACKAGE_NAME}，并安装启动 ${UNIT_NAME}。数据目录保留。是否继续？`,
  );

  if (!proceed) {
    return { action: "cancelled" };
  }

  const unitDir = options.unitDir ?? resolveUnitDir(process.env);
  const legacyUnit = await removeLegacyUnit(run, unitDir, options.paths.agentDir);
  const packages = options.packages ?? createGlobalPackages();
  const findCommand = options.findCommand ?? findCommandPath;
  const legacyPackage = await removeLegacyPackage(packages, findCommand, options.io);
  const installed = await serviceInstall({ ...options, systemctl: run });

  return {
    action: "migrated",
    legacyUnit,
    legacyPackage,
    unit: installed.unit,
    unitPath: installed.unitPath,
    state: installed.state,
    dataPath: options.paths.dataDir,
  };
}

async function removeLegacyUnit(
  run: SystemdRunner,
  unitDir: string,
  agentDir: string,
): Promise<"removed" | "absent"> {
  const properties = await queryUnit(LEGACY_UNIT_NAME, run);

  if (properties.loadState !== "not-found") {
    const fragment = properties.fragmentPath;

    if (fragment === undefined) {
      throw new MigrateError(`无法确定已加载的旧单元文件：${LEGACY_UNIT_NAME}`);
    }

    const loaded = await readOwnedFragment(fragment, LEGACY_OWNERSHIP_KEY, LEGACY_OWNER);

    if (!loaded.owned) {
      throw new MigrateError(`旧单元不属于本项目：${fragment}（缺少归属标记）`);
    }

    assertUnitMatchesAgentDir(loaded.content, agentDir);
    await requireSuccess(run(["stop", LEGACY_UNIT_NAME]), "stop");
    await requireSuccess(run(["disable", LEGACY_UNIT_NAME]), "disable");
    await rm(loaded.path, { force: true });
    await requireSuccess(run(["daemon-reload"]), "daemon-reload");

    return "removed";
  }

  const legacyPath = join(unitDir, LEGACY_UNIT_NAME);
  const exists = await pathExists(legacyPath);

  if (!exists) {
    return "absent";
  }

  const loaded = await readOwnedFragment(legacyPath, LEGACY_OWNERSHIP_KEY, LEGACY_OWNER);

  if (!loaded.owned) {
    throw new MigrateError(`旧单元不属于本项目：${legacyPath}（缺少归属标记）`);
  }

  assertUnitMatchesAgentDir(loaded.content, agentDir);
  await rm(legacyPath, { force: true });
  await requireSuccess(run(["daemon-reload"]), "daemon-reload");

  return "removed";
}

async function removeLegacyPackage(
  packages: GlobalPackageManager,
  findCommand: CommandFinder,
  io: CliIo,
): Promise<"removed" | "absent"> {
  const installed = await packages.installed(LEGACY_PACKAGE_NAME);

  if (!installed) {
    return "absent";
  }

  await packages.uninstall(LEGACY_PACKAGE_NAME, io);

  if (await packages.installed(LEGACY_PACKAGE_NAME)) {
    throw new MigrateError(`卸载后仍检测到全局包 ${LEGACY_PACKAGE_NAME}`);
  }

  const commandPath = await findCommand(LEGACY_COMMAND_NAME);

  if (commandPath !== undefined) {
    throw new MigrateError(
      `卸载后旧命令 ${LEGACY_COMMAND_NAME} 仍然存在：${commandPath}，请手动移除后重新运行`,
    );
  }

  return "removed";
}

async function pathExists(path: string): Promise<boolean> {
  try {
    await lstat(path);

    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return false;
    }

    throw error;
  }
}

async function requireSuccess(result: Promise<CommandResult>, action: string): Promise<void> {
  const { code, stderr } = await result;

  if (code !== 0) {
    throw new MigrateError(`systemctl ${action} 失败：${stderr.trim() || `退出码 ${code}`}`);
  }
}

function createGlobalPackages(): GlobalPackageManager {
  return {
    installed: npmPackageInstalled,
    uninstall: npmUninstallGlobal,
  };
}

function npmPackageInstalled(name: string): Promise<boolean> {
  return new Promise((resolve, reject) => {
    execFile(
      "npm",
      ["list", "--global", "--depth=0", "--json"],
      { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 },
      (error, stdout, stderr) => {
        if (error !== null && stdout.trim() === "") {
          const missing = (error as NodeJS.ErrnoException).code === "ENOENT";

          reject(
            new MigrateError(
              missing
                ? "无法执行 npm，请确认 npm 在 PATH 中"
                : `读取全局包失败：${stderr.trim() || error.message}`,
            ),
          );
          return;
        }

        let parsed: { dependencies?: Record<string, unknown> };

        try {
          parsed = JSON.parse(stdout) as { dependencies?: Record<string, unknown> };
        } catch (parseError) {
          reject(new MigrateError(`无法解析 npm 输出：${(parseError as Error).message}`));
          return;
        }

        resolve(parsed.dependencies !== undefined && name in parsed.dependencies);
      },
    );
  });
}

function npmUninstallGlobal(name: string, io: CliIo): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn("npm", ["uninstall", "--global", name], {
      stdio: ["ignore", "pipe", "pipe"],
    });

    // npm 的实时输出写标准错误，标准输出留给命令结果。
    child.stdout.on("data", (chunk: Buffer) => {
      io.stderr(chunk.toString("utf8").trimEnd());
    });
    child.stderr.on("data", (chunk: Buffer) => {
      io.stderr(chunk.toString("utf8").trimEnd());
    });
    child.on("error", (error) => {
      reject(new MigrateError(`无法执行 npm：${error.message}`));
    });
    child.on("close", (code) => {
      if (code === 0) {
        resolve();
        return;
      }

      reject(new MigrateError(`npm 卸载 ${name} 失败，退出码 ${code ?? "未知"}`));
    });
  });
}

async function findCommandPath(command: string): Promise<string | undefined> {
  const pathValue = process.env.PATH ?? "";

  for (const directory of pathValue.split(delimiter)) {
    if (directory === "") {
      continue;
    }

    const candidate = join(directory, command);

    try {
      await access(candidate, constants.X_OK);

      return candidate;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;

      if (code === "ENOENT" || code === "EACCES" || code === "ENOTDIR") {
        continue;
      }

      throw error;
    }
  }

  return undefined;
}
