import type { PiImPaths } from "../../core/config/paths.ts";
import { formatDisplayTimestamp } from "../../core/time.ts";
import { type CliIo, printJson } from "../io.ts";
import { migrateService } from "../systemd/migrate.ts";
import {
  type LogsReport,
  type ServiceCommandOptions,
  type ServiceStatusReport,
  serviceControl,
  serviceInstall,
  serviceLogs,
  serviceStatus,
  serviceUninstall,
} from "../systemd/service.ts";
import type { SystemdRunner } from "../systemd/systemctl.ts";
import { printFields } from "./common.ts";

export interface SystemdCommandOptions {
  paths: PiImPaths;
  json: boolean;
  io: CliIo;
  unitDir?: string;
  unitName?: string;
  nodeExecutable?: string;
  cliEntry?: string;
  confirm?: (question: string) => Promise<boolean>;
  interactive?: boolean;
  systemctl?: SystemdRunner;
}

export async function startCommand(options: SystemdCommandOptions): Promise<void> {
  await emitStatus(options, await serviceControl("start", toServiceOptions(options)));
}

export async function stopCommand(options: SystemdCommandOptions): Promise<void> {
  await emitStatus(options, await serviceControl("stop", toServiceOptions(options)));
}

export async function restartCommand(options: SystemdCommandOptions): Promise<void> {
  await emitStatus(options, await serviceControl("restart", toServiceOptions(options)));
}

export async function serviceStatusCommand(options: SystemdCommandOptions): Promise<void> {
  await emitStatus(options, await serviceStatus(toServiceOptions(options)));
}

export async function serviceInstallCommand(options: SystemdCommandOptions): Promise<void> {
  const report = await serviceInstall(toServiceOptions(options));

  if (options.json) {
    printJson(options.io, report);
    return;
  }

  printFields(options.io, [
    ["操作", "已安装并启动"],
    ["单元", report.unit],
    ["单元文件", report.unitPath],
    ["状态", report.state],
  ]);
}

export async function serviceUninstallCommand(options: SystemdCommandOptions): Promise<void> {
  const report = await serviceUninstall(toServiceOptions(options));

  if (options.json) {
    printJson(options.io, report);
    return;
  }

  printFields(options.io, [
    ["操作", "已卸载"],
    ["单元", report.unit],
    ["数据目录", report.dataPath],
    ["数据已删除", report.dataRemoved ? "是" : "否"],
  ]);
}

export async function migrateCommand(options: SystemdCommandOptions): Promise<void> {
  const report = await migrateService(toServiceOptions(options));

  if (report.action === "cancelled") {
    options.io.stdout("已取消迁移");
    return;
  }

  printFields(options.io, [
    ["旧单元", report.legacyUnit === "removed" ? "已移除" : "不存在，跳过"],
    ["旧包", report.legacyPackage === "removed" ? "已卸载" : "未安装，跳过"],
    ["单元", report.unit],
    ["单元文件", report.unitPath],
    ["状态", report.state],
    ["数据目录", `${report.dataPath}（已保留）`],
  ]);
}

export async function logsCommand(
  options: SystemdCommandOptions & { lines?: number },
): Promise<void> {
  const report: LogsReport = await serviceLogs({
    ...toServiceOptions(options),
    ...(options.lines === undefined ? {} : { lines: options.lines }),
  });

  if (options.json) {
    printJson(options.io, report);
    return;
  }

  if (report.entries.length === 0) {
    options.io.stdout("没有日志记录");
    return;
  }

  for (const entry of report.entries) {
    const time = entry.time === "" ? "" : formatDisplayTimestamp(entry.time);
    options.io.stdout(`${time}\t${entry.priority}\t${entry.message}`);
  }
}

async function emitStatus(
  options: SystemdCommandOptions,
  report: ServiceStatusReport,
): Promise<void> {
  if (options.json) {
    printJson(options.io, report);
    return;
  }

  printFields(options.io, [
    ["单元", report.unit],
    ["状态", report.state],
    ["LoadState", report.loadState],
    ["ActiveState", report.activeState],
    ["SubState", report.subState],
    ["单元文件状态", report.unitFileState],
    ["PID", report.mainPid === undefined ? undefined : String(report.mainPid)],
    ["启动时间", report.startedAt],
  ]);
}

function toServiceOptions(options: SystemdCommandOptions): ServiceCommandOptions {
  return {
    paths: options.paths,
    json: options.json,
    io: options.io,
    ...(options.unitDir === undefined ? {} : { unitDir: options.unitDir }),
    ...(options.unitName === undefined ? {} : { unitName: options.unitName }),
    ...(options.nodeExecutable === undefined ? {} : { nodeExecutable: options.nodeExecutable }),
    ...(options.cliEntry === undefined ? {} : { cliEntry: options.cliEntry }),
    ...(options.confirm === undefined ? {} : { confirm: options.confirm }),
    ...(options.interactive === undefined ? {} : { interactive: options.interactive }),
    ...(options.systemctl === undefined ? {} : { systemctl: options.systemctl }),
  };
}
