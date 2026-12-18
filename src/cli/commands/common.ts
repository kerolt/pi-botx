import type { ChannelCommandPanelReport } from "../../core/contracts/index.ts";
import type { CliIo } from "../io.ts";

export interface ControlCommandOptions {
  socketPath: string;
  json: boolean;
  io: CliIo;
}

/** 把投递目标键中的控制字符替换为可读分隔符。 */
export function displayTargetKey(targetKey: string): string {
  return targetKey.split("\u0001").join("|");
}

export function printFields(
  io: CliIo,
  fields: ReadonlyArray<readonly [string, string | undefined]>,
): void {
  for (const [label, value] of fields) {
    io.stdout(`${label}：${value === undefined ? "-" : value}`);
  }
}

/** 命令面板结果的单行说明，没有结果时返回 undefined。 */
export function commandPanelSummary(source: {
  commands?: ChannelCommandPanelReport;
  commandPanelError?: string;
}): string | undefined {
  if (source.commandPanelError !== undefined) {
    return `同步失败：${source.commandPanelError}`;
  }

  const report = source.commands;

  if (report === undefined) {
    return undefined;
  }

  const failed = report.failed.length === 0 ? "" : `，失败 ${report.failed.length} 条`;

  return `新增 ${report.added.length} 条，更新 ${report.updated.length} 条，删除 ${report.removed.length} 条${failed}`;
}
