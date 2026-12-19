import { lstat, mkdir, readFile, rm } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { writeFileAtomic } from "../../core/config/atomic.ts";
import type { PiImPaths } from "../../core/config/paths.ts";
import type { CliIo } from "../io.ts";
import {
  assertSystemdAvailable,
  classifyUnit,
  journalctl,
  queryUnit,
  type ServiceState,
  type SystemdRunner,
  SystemdUnavailableError,
  systemctl,
  UnitNotInstalledError,
} from "./systemctl.ts";
import {
  assertPrintable,
  LEGACY_UNIT_NAME,
  OWNER,
  OWNERSHIP_KEY,
  ownershipOf,
  renderUnit,
  resolveCliEntry,
  resolveHomeDir,
  resolveUnitDir,
  UNIT_NAME,
  unitPaths,
  unitUsesAgentDirectory,
} from "./unit.ts";

export interface ServiceCommandOptions {
  paths: PiImPaths;
  homeDir?: string;
  unitDir?: string;
  unitName?: string;
  nodeExecutable?: string;
  cliEntry?: string;
  json: boolean;
  io: CliIo;
  /** 交互确认。默认写入标准错误并从终端读取。 */
  confirm?: (question: string) => Promise<boolean>;
  /** 交互能力判定，默认检查 TTY。 */
  interactive?: boolean;
  /** systemctl 调用入口，默认调用真实用户级 systemd。 */
  systemctl?: SystemdRunner;
}

interface ResolvedServiceOptions extends ServiceCommandOptions {
  homeDir: string;
  unitDir: string;
  unitName: string;
  unitPath: string;
  nodeExecutable: string;
  cliEntry: string;
  runSystemctl: SystemdRunner;
}

function resolveOptions(options: ServiceCommandOptions): ResolvedServiceOptions {
  const homeDir = options.homeDir ?? resolveHomeDir(process.env);
  const unitDir = options.unitDir ?? resolveUnitDir(process.env);
  const unitName = options.unitName ?? UNIT_NAME;
  const resolved = unitPaths(process.env, unitDir, unitName);

  return {
    ...options,
    homeDir,
    unitDir,
    unitName,
    unitPath: resolved.unitPath,
    nodeExecutable: options.nodeExecutable ?? process.execPath,
    cliEntry: options.cliEntry ?? resolveCliEntry(),
    runSystemctl: options.systemctl ?? systemctl,
  };
}

export interface ServiceStatusReport {
  unit: string;
  unitPath: string;
  installed: boolean;
  state: ServiceState;
  loadState: string;
  activeState: string;
  subState: string;
  unitFileState: string;
  fragmentPath?: string;
  owned: boolean;
  mainPid?: number;
  startedAt?: string;
}

/** 查询并分类当前项目的服务状态。 */
export async function serviceStatus(options: ServiceCommandOptions): Promise<ServiceStatusReport> {
  const resolved = resolveOptions(options);

  await assertSystemdAvailable(resolved.runSystemctl);

  const properties = await queryUnit(resolved.unitName, resolved.runSystemctl);
  const installed = properties.loadState !== "not-found";
  const fragment = properties.fragmentPath;
  let owned = false;

  if (fragment !== undefined) {
    try {
      owned = (await readOwnedFragment(fragment)).owned;
    } catch {
      owned = false;
    }
  }

  return {
    unit: resolved.unitName,
    // 已加载时报告管理器实际选择的路径。
    unitPath: fragment ?? resolved.unitPath,
    installed,
    state: classifyUnit(properties),
    loadState: properties.loadState,
    activeState: properties.activeState,
    subState: properties.subState,
    unitFileState: properties.unitFileState,
    ...(fragment === undefined ? {} : { fragmentPath: fragment }),
    owned,
    ...(properties.mainPid === undefined ? {} : { mainPid: properties.mainPid }),
    ...(properties.startedAt === undefined ? {} : { startedAt: properties.startedAt }),
  };
}

interface OwnedFragment {
  owned: boolean;
  content: string;
  path: string;
}

/**
 * 读取管理器实际加载的单元文件。符号链接一律拒绝，
 * 避免通过链接读取或改写外部文件。
 */
export async function readOwnedFragment(
  fragmentPath: string,
  ownershipKey: string = OWNERSHIP_KEY,
  owner: string = OWNER,
): Promise<OwnedFragment> {
  let stats: Awaited<ReturnType<typeof lstat>>;

  try {
    stats = await lstat(fragmentPath);
  } catch {
    throw new UnitNotInstalledError(`单元文件不存在：${fragmentPath}`);
  }

  if (stats.isSymbolicLink()) {
    throw new SystemdUnavailableError(`单元文件是符号链接，拒绝操作：${fragmentPath}`);
  }

  if (!stats.isFile()) {
    throw new SystemdUnavailableError(`单元路径不是普通文件：${fragmentPath}`);
  }

  const content = await readFile(fragmentPath, "utf8");

  return { owned: ownershipOf(content, ownershipKey) === owner, content, path: fragmentPath };
}

export interface InstallReport extends ServiceStatusReport {
  action: "installed";
}

/** 生成、启用并启动用户服务。只覆盖带本项目管理标记的单元。 */
export async function serviceInstall(options: ServiceCommandOptions): Promise<InstallReport> {
  assertDefaultDataDir(options.paths);
  const resolved = resolveOptions(options);

  await assertSystemdAvailable(resolved.runSystemctl);
  await assertNoLegacyUnit(resolved);
  await assertNoForeignUnit(resolved);

  const content = renderUnit({
    agentDir: resolved.paths.agentDir,
    homeDir: resolved.homeDir,
    nodeExecutable: resolved.nodeExecutable,
    cliEntry: resolved.cliEntry,
  });

  await mkdir(dirname(resolved.unitPath), { recursive: true, mode: 0o700 });
  await writeFileAtomic(resolved.unitPath, content, 0o644);

  await requireSuccess(resolved.runSystemctl(["daemon-reload"]), "daemon-reload");
  await requireSuccess(resolved.runSystemctl(["enable", resolved.unitName]), "enable");
  await requireSuccess(resolved.runSystemctl(["start", resolved.unitName]), "start");

  return { action: "installed", ...(await serviceStatus(options)) };
}

/**
 * 安装前检查冲突：目标路径或管理器已加载的路径指向其他文件时拒绝。
 * 同一路径上的带标记单元允许覆盖。
 */
async function assertNoForeignUnit(resolved: ResolvedServiceOptions): Promise<void> {
  const properties = await queryUnit(resolved.unitName, resolved.runSystemctl);
  const fragment = properties.fragmentPath;

  if (fragment !== undefined && resolve(fragment) !== resolve(resolved.unitPath)) {
    const loaded = await readOwnedFragment(fragment).catch(() => undefined);

    if (loaded === undefined || !loaded.owned) {
      throw new SystemdUnavailableError(
        `${resolved.unitName} 已从其他路径加载：${fragment}，拒绝覆盖`,
      );
    }

    throw new SystemdUnavailableError(
      `${resolved.unitName} 已从其他路径加载：${fragment}，请先移除该单元`,
    );
  }

  try {
    const existing = await readOwnedFragment(resolved.unitPath);

    if (!existing.owned) {
      throw new SystemdUnavailableError(`单元文件已存在且不属于本项目：${resolved.unitPath}`);
    }
  } catch (error) {
    if (error instanceof UnitNotInstalledError) {
      return;
    }

    throw error;
  }
}

/** 启动、停止或重启已安装的服务。 */
export async function serviceControl(
  action: "start" | "stop" | "restart",
  options: ServiceCommandOptions,
): Promise<ServiceStatusReport> {
  const resolved = resolveOptions(options);

  await assertSystemdAvailable(resolved.runSystemctl);
  await assertNoLegacyUnit(resolved);
  await assertOwnedLoadedUnit(resolved);

  await requireSuccess(resolved.runSystemctl([action, resolved.unitName]), action);

  return serviceStatus(options);
}

export interface LogEntry {
  time: string;
  priority: string;
  message: string;
}

export interface LogsReport {
  unit: string;
  entries: LogEntry[];
}

/** 读取 journald 中当前单元最近记录。 */
export async function serviceLogs(
  options: ServiceCommandOptions & { lines?: number },
): Promise<LogsReport> {
  const resolved = resolveOptions(options);
  const lines = options.lines ?? 50;

  await assertSystemdAvailable(resolved.runSystemctl);

  const result = await journalctl([
    "-u",
    resolved.unitName,
    "-n",
    String(lines),
    "--no-pager",
    "-o",
    "json",
  ]);

  if (result.code !== 0) {
    throw new SystemdUnavailableError(
      `journalctl 读取失败：${result.stderr.trim() || `退出码 ${result.code}`}`,
    );
  }

  return { unit: resolved.unitName, entries: parseJournalJson(result.stdout) };
}

/** 解析 journalctl 的 JSON 输出。 */
export function parseJournalJson(stdout: string): LogEntry[] {
  const entries: LogEntry[] = [];

  for (const line of stdout.split("\n")) {
    if (line.trim() === "") {
      continue;
    }

    const record = JSON.parse(line) as Record<string, unknown>;
    const message = typeof record.MESSAGE === "string" ? record.MESSAGE : "";
    const timestamp =
      typeof record.__REALTIME_TIMESTAMP === "string" ? record.__REALTIME_TIMESTAMP : "";
    const priority = typeof record.PRIORITY === "string" ? record.PRIORITY : "";

    entries.push({
      time: formatJournalTime(timestamp),
      priority,
      message,
    });
  }

  return entries;
}

function formatJournalTime(microseconds: string): string {
  if (microseconds === "") {
    return "";
  }

  const value = Number(microseconds);

  return Number.isFinite(value) ? new Date(value / 1000).toISOString() : microseconds;
}

export interface UninstallReport {
  action: "uninstalled";
  unit: string;
  dataRemoved: boolean;
  dataPath: string;
}

export function assertDefaultDataDir(paths: PiImPaths): void {
  if (paths.dataDir !== join(paths.agentDir, "im")) {
    throw new SystemdUnavailableError("systemd 安装和卸载只支持默认数据目录，请使用 <agentDir>/im");
  }
}

/** 校验单元声明的 agent directory 与当前选择一致。 */
export function assertUnitMatchesAgentDir(unitContent: string, agentDir: string): void {
  if (!unitUsesAgentDirectory(unitContent, agentDir)) {
    throw new SystemdUnavailableError(`Pi 共享目录与单元不一致：${agentDir}`);
  }
}

/**
 * 卸载服务。只允许交互运行；先移除单元，再按确认结果删除
 * 选中服务所属的整个 im 数据目录，默认保留。
 */
export async function serviceUninstall(options: ServiceCommandOptions): Promise<UninstallReport> {
  assertDefaultDataDir(options.paths);
  const resolved = resolveOptions(options);
  const interactive = options.interactive ?? process.stdin.isTTY === true;

  if (!interactive) {
    throw new SystemdUnavailableError("service uninstall 只支持交互式运行");
  }

  await assertSystemdAvailable(resolved.runSystemctl);
  await assertNoLegacyUnit(resolved);
  const loaded = await assertOwnedLoadedUnit(resolved);
  const { agentDir, dataDir } = resolved.paths;

  assertUnitMatchesAgentDir(loaded.content, agentDir);

  await requireSuccess(resolved.runSystemctl(["stop", resolved.unitName]), "stop");
  await requireSuccess(resolved.runSystemctl(["disable", resolved.unitName]), "disable");
  await rm(loaded.path, { force: true });
  await requireSuccess(resolved.runSystemctl(["daemon-reload"]), "daemon-reload");

  const confirm = options.confirm ?? defaultConfirm();
  const removeData = await confirm(`是否删除数据目录 ${dataDir}？默认保留`);

  let dataRemoved = false;

  if (removeData) {
    await removeImDataDir(dataDir);
    dataRemoved = true;
  }

  return {
    action: "uninstalled",
    unit: resolved.unitName,
    dataRemoved,
    dataPath: dataDir,
  };
}

/** 删除确认后的整个 im 数据目录（含凭据与会话）。 */
export async function removeImDataDir(dataDir: string): Promise<void> {
  await rm(dataDir, { recursive: true, force: true });
}

export function defaultConfirm(): (question: string) => Promise<boolean> {
  return async (question) => {
    // 提示写入标准错误，标准输出只保留命令结果。
    const readline = createInterface({ input: process.stdin, output: process.stderr });

    try {
      const answer = await readline.question(`${question} [y/N] `);

      return /^y(es)?$/i.test(answer.trim());
    } finally {
      readline.close();
    }
  };
}

/**
 * 要求管理器已加载当前单元，且实际单元文件带有本项目管理标记。
 * 返回读取到的内容，供后续校验。
 */
export async function assertOwnedLoadedUnit(
  resolved: ResolvedServiceOptions,
): Promise<OwnedFragment> {
  const properties = await queryUnit(resolved.unitName, resolved.runSystemctl);

  if (properties.loadState === "not-found") {
    throw new UnitNotInstalledError(`服务未安装：${resolved.unitName}（${resolved.unitPath}）`);
  }

  const fragment = properties.fragmentPath;

  if (fragment === undefined) {
    throw new SystemdUnavailableError(`无法确定已加载的单元文件：${resolved.unitName}`);
  }

  const loaded = await readOwnedFragment(fragment);

  if (!loaded.owned) {
    throw new SystemdUnavailableError(`已加载的单元不属于本项目：${fragment}（缺少归属标记）`);
  }

  return loaded;
}

/** 单元文件存在时必须带有本项目管理标记；不存在时允许创建。 */
export async function assertOwnedOrAbsent(unitPath: string): Promise<void> {
  try {
    const existing = await readOwnedFragment(unitPath);

    if (!existing.owned) {
      throw new SystemdUnavailableError(`单元文件已存在且不属于本项目：${unitPath}`);
    }
  } catch (error) {
    if (error instanceof UnitNotInstalledError) {
      return;
    }

    throw error;
  }
}

export async function assertNoLegacyUnit(resolved: ResolvedServiceOptions): Promise<void> {
  const legacyPath = join(resolved.unitDir, LEGACY_UNIT_NAME);

  try {
    await lstat(legacyPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return;
    }

    throw error;
  }

  throw new SystemdUnavailableError(`检测到旧服务 ${LEGACY_UNIT_NAME}，请先运行 pi-botx migrate`);
}

async function requireSuccess(
  result: Promise<{ code: number; stderr: string }>,
  action: string,
): Promise<void> {
  const { code, stderr } = await result;

  if (code !== 0) {
    throw new SystemdUnavailableError(
      `systemctl ${action} 失败：${stderr.trim() || `退出码 ${code}`}`,
    );
  }
}

export { assertPrintable };
