import { execFile } from "node:child_process";

export interface CommandResult {
  code: number;
  stdout: string;
  stderr: string;
}

/** systemd 不可用。命令直接报告，不做降级。 */
export class SystemdUnavailableError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "SystemdUnavailableError";
  }
}

/** 单元未安装或不属于本项目。 */
export class UnitNotInstalledError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UnitNotInstalledError";
  }
}

function exec(command: string, args: readonly string[]): Promise<CommandResult> {
  return new Promise((resolve, reject) => {
    execFile(command, [...args], { encoding: "utf8" }, (error, stdout, stderr) => {
      if (error === null) {
        resolve({ code: 0, stdout, stderr });
        return;
      }

      const code = typeof error.code === "number" ? error.code : 1;

      if (code === 0) {
        resolve({ code, stdout, stderr });
        return;
      }

      if (isMissingBinary(error)) {
        reject(new SystemdUnavailableError(`未找到可执行文件：${command}`, { cause: error }));
        return;
      }

      resolve({ code, stdout, stderr });
    });
  });
}

function isMissingBinary(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code?: unknown }).code === "ENOENT"
  );
}

/** 执行 `systemctl --user` 子命令。 */
export function systemctl(args: readonly string[]): Promise<CommandResult> {
  return exec("systemctl", ["--user", ...args]);
}

/** systemctl 调用入口，测试与迁移流程可以注入受控实现。 */
export type SystemdRunner = (args: readonly string[]) => Promise<CommandResult>;

/** 执行 `journalctl --user` 子命令。 */
export function journalctl(args: readonly string[]): Promise<CommandResult> {
  return exec("journalctl", ["--user", ...args]);
}

/** 探测用户级 systemd 是否可用。 */
export async function assertSystemdAvailable(run: SystemdRunner = systemctl): Promise<void> {
  const result = await run(["show-environment"]);

  if (result.code !== 0) {
    throw new SystemdUnavailableError(
      `用户级 systemd 不可用：${result.stderr.trim() || "systemctl 返回非零退出码"}`,
    );
  }
}

const SHOW_PROPERTIES = [
  "LoadState",
  "ActiveState",
  "SubState",
  "UnitFileState",
  "FragmentPath",
  "ExecMainPID",
  "ExecMainStartTimestamp",
] as const;

export interface UnitProperties {
  loadState: string;
  activeState: string;
  subState: string;
  unitFileState: string;
  /** 管理器实际加载的单元文件路径。 */
  fragmentPath?: string;
  mainPid?: number;
  startedAt?: string;
}

/** 读取单元的稳定字段。 */
export async function queryUnit(
  unitName: string,
  run: SystemdRunner = systemctl,
): Promise<UnitProperties> {
  const result = await run(["show", unitName, `--property=${SHOW_PROPERTIES.join(",")}`]);

  if (result.code !== 0) {
    throw new SystemdUnavailableError(
      `无法查询单元 ${unitName}：${result.stderr.trim() || "systemctl 返回非零退出码"}`,
    );
  }

  const properties = parseShowOutput(result.stdout);

  return {
    loadState: properties.LoadState ?? "not-found",
    activeState: properties.ActiveState ?? "inactive",
    subState: properties.SubState ?? "dead",
    unitFileState: properties.UnitFileState ?? "",
    ...(properties.FragmentPath === undefined || properties.FragmentPath === ""
      ? {}
      : { fragmentPath: properties.FragmentPath }),
    ...(properties.ExecMainPID === undefined || properties.ExecMainPID === "0"
      ? {}
      : { mainPid: Number(properties.ExecMainPID) }),
    ...(properties.ExecMainStartTimestamp === undefined || properties.ExecMainStartTimestamp === ""
      ? {}
      : { startedAt: properties.ExecMainStartTimestamp }),
  };
}

/** 解析 `systemctl show` 的 KEY=VALUE 输出。 */
export function parseShowOutput(stdout: string): Record<string, string> {
  const entries: Record<string, string> = {};

  for (const line of stdout.split("\n")) {
    const index = line.indexOf("=");

    if (index <= 0) {
      continue;
    }

    entries[line.slice(0, index)] = line.slice(index + 1).trim();
  }

  return entries;
}

export type ServiceState =
  | "not_installed"
  | "running"
  | "stopped"
  | "activating"
  | "deactivating"
  | "failed";

/** 把 systemd 状态映射为对用户有意义的分类。 */
export function classifyUnit(properties: UnitProperties): ServiceState {
  if (properties.loadState === "not-found") {
    return "not_installed";
  }

  if (properties.activeState === "failed" || properties.subState === "failed") {
    return "failed";
  }

  if (properties.activeState === "activating") {
    return "activating";
  }

  if (properties.activeState === "deactivating") {
    return "deactivating";
  }

  if (properties.activeState === "active") {
    return "running";
  }

  return "stopped";
}
