import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const UNIT_NAME = "pimo.service";
export const OWNER = "pimo";
export const OWNERSHIP_KEY = "X-Pimo-Managed";
export const OWNERSHIP_MARKER = `# ${OWNERSHIP_KEY}=${OWNER}`;
export const LEGACY_UNIT_NAME = "pi-im.service";
export const LEGACY_OWNER = "pi-im";
export const LEGACY_OWNERSHIP_KEY = "X-PiIm-Managed";

export interface UnitInput {
  agentDir: string;
  homeDir: string;
  nodeExecutable: string;
  cliEntry: string;
  /** 单元文件里可读的说明，便于识别归属。 */
  description?: string;
}

/** 用户级 systemd 单元目录。 */
export function resolveUnitDir(env: NodeJS.ProcessEnv = process.env): string {
  const configHome = env.XDG_CONFIG_HOME;

  if (configHome !== undefined && configHome !== "") {
    return join(configHome, "systemd", "user");
  }

  return join(homedir(), ".config", "systemd", "user");
}

/** 当前 CLI 入口的绝对路径，构建产物与源码运行都指向 index。 */
export function resolveCliEntry(): string {
  return resolve(fileURLToPath(new URL("../index.js", import.meta.url)));
}

export function resolveHomeDir(env: NodeJS.ProcessEnv = process.env): string {
  return env.HOME === undefined || env.HOME === "" ? homedir() : resolve(env.HOME);
}

/** 含有控制字符的值无法可靠转义，直接拒绝。 */
export function assertPrintable(value: string, label: string): void {
  for (const character of value) {
    const code = character.codePointAt(0) ?? 0;

    if (code < 0x20 || code === 0x7f) {
      throw new Error(`${label} 含有无法转义的控制字符`);
    }
  }
}

/**
 * systemd 参数转义。含空格、引号、反斜杠或展开字符的值使用双引号包裹；
 * `%` 与 `$` 在 ExecStart 中会被 systemd 展开，需要转义成字面量。
 */
export function escapeSystemdValue(value: string, options: { exec?: boolean } = {}): string {
  assertPrintable(value, "单元参数");

  const escaped = value
    .replace(/\\/g, "\\\\")
    .replace(/"/g, '\\"')
    .replace(/%/g, "%%")
    .replace(/\$/g, options.exec === true ? () => "$$" : () => "$");

  if (value !== "" && !/[\s"'\\%$]/.test(value)) {
    return value;
  }

  return `"${escaped}"`;
}

/**
 * Environment 的值不展开 `$`，但 `%` 仍需写成 `%%`；
 * 双引号内的反斜杠需转义。
 */
export function escapeEnvironmentValue(value: string): string {
  assertPrintable(value, "Environment 值");

  const escaped = value.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/%/g, "%%");

  return `"${escaped}"`;
}

export function renderExecStart(argv: readonly string[]): string {
  return argv.map((argument) => escapeSystemdValue(argument, { exec: true })).join(" ");
}

/** WorkingDirectory 读取整行路径，空格与反斜杠按原样保留。 */
export function escapeUnitPath(value: string): string {
  assertPrintable(value, "单元路径");

  const path = value.replace(/%/g, "%%");
  return path.endsWith(" ") || path.endsWith("\\") ? `${path}/.` : path;
}

/** 生成带项目归属注释的用户服务单元。 */
export function renderUnit(input: UnitInput): string {
  const description = input.description ?? "Pimo gateway";
  assertPrintable(description, "服务说明");

  return [
    "[Unit]",
    OWNERSHIP_MARKER,
    `Description=${description}`,
    "After=network-online.target",
    "",
    "[Service]",
    "Type=simple",
    `WorkingDirectory=${escapeUnitPath(input.homeDir)}`,
    agentEnvironmentLine(input.agentDir),
    "UnsetEnvironment=PI_IM_DATA_DIR",
    `ExecStart=${renderExecStart([input.nodeExecutable, input.cliEntry, "run"])}`,
    `ExecStopPost=-${renderExecStart([input.nodeExecutable, input.cliEntry, "notify-exit"])}`,
    "Restart=always",
    "RestartSec=5",
    "NoNewPrivileges=true",
    "",
    "[Install]",
    "WantedBy=default.target",
    "",
  ].join("\n");
}

/** 读取单元内容中的归属标记（注释或键值形式）。 */
export function ownershipOf(
  content: string,
  markerKey: string = OWNERSHIP_KEY,
): string | undefined {
  for (const line of content.split("\n")) {
    const trimmed = line.trim();

    if (trimmed.startsWith("#")) {
      const comment = trimmed.slice(1).trim();
      const index = comment.indexOf("=");

      if (index > 0 && comment.slice(0, index).trim() === markerKey) {
        return comment.slice(index + 1).trim();
      }

      continue;
    }

    const [key, ...rest] = trimmed.split("=");

    if (key?.trim() === markerKey) {
      return rest.join("=").trim();
    }
  }

  return undefined;
}

/** 检查单元是否包含项目生成的 agent directory 环境设置。 */
export function unitUsesAgentDirectory(content: string, agentDir: string): boolean {
  const expected = agentEnvironmentLine(agentDir);
  return content.split("\n").some((line) => line.trim() === expected);
}

/** 检查单元是否配置了 `ExecStopPost=` 退出提示钩子。 */
export function unitHasNotifyExitHook(content: string): boolean {
  return content
    .split("\n")
    .some((line) => line.trim().startsWith("ExecStopPost=") && line.includes("notify-exit"));
}

function agentEnvironmentLine(agentDir: string): string {
  return `Environment=${escapeEnvironmentValue(`PI_CODING_AGENT_DIR=${agentDir}`)}`;
}

export interface UnitPaths {
  unitDir: string;
  unitName: string;
  unitPath: string;
}

export function unitPaths(
  env: NodeJS.ProcessEnv = process.env,
  unitDir = resolveUnitDir(env),
  unitName = UNIT_NAME,
): UnitPaths {
  return { unitDir, unitName, unitPath: join(unitDir, unitName) };
}

/** 单元文件目录，用于测试与诊断。 */
export function unitDirectoryOf(unitPath: string): string {
  return dirname(unitPath);
}
