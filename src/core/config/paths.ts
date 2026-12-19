import { homedir } from "node:os";
import { join, resolve } from "node:path";

/** 与普通 `pi` 共享的 agent directory。 */
export const AGENT_DIR_ENV = "PI_CODING_AGENT_DIR";
export const DATA_DIR_ENV = "PI_IM_DATA_DIR";
export const WORKSPACE_ENV = "PI_IM_WORKSPACE";

export interface PiImPaths {
  /** Pi 的 agent directory，普通 `pi` 与 `pi-botx` 共享。 */
  agentDir: string;
  /** `pi-botx` 的独立数据目录。 */
  dataDir: string;
  defaultWorkspace: string;
  configPath: string;
  credentialsPath: string;
  personasDir: string;
}

/** 解析共享目录、服务数据目录和新增 Bot 的默认工作区。 */
export function resolvePiImPaths(env: NodeJS.ProcessEnv = process.env): PiImPaths {
  const home = env.HOME || homedir();
  const agentDir = resolve(env[AGENT_DIR_ENV] || join(home, ".pi", "agent"));
  const dataDir = resolve(env[DATA_DIR_ENV] || join(agentDir, "im"));
  const defaultWorkspace = resolveWorkspacePath(
    env[WORKSPACE_ENV] || join(home, ".pi", "im"),
    home,
  );

  return {
    agentDir,
    dataDir,
    defaultWorkspace,
    configPath: join(dataDir, "config.json"),
    credentialsPath: join(dataDir, "credentials.json"),
    personasDir: join(dataDir, "personas"),
  };
}

export function resolveWorkspacePath(path: string, home = homedir()): string {
  return resolve(path.startsWith("~/") ? join(home, path.slice(2)) : path);
}
