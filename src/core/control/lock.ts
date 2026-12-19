import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import lockfile from "proper-lockfile";
import { ControlError } from "./errors.ts";

export interface RunLock {
  release(): Promise<void>;
}

/**
 * 进程级独占锁。在与控制 Socket 同一 im 目录下持有，
 * 用于保护陈旧端点清理与绑定过程，进程异常退出后可回收。
 */
export async function acquireRunLock(dataDir: string): Promise<RunLock> {
  await mkdir(dataDir, { recursive: true, mode: 0o700 });

  const target = join(dataDir, ".run.lock");
  await writeFile(target, "", { mode: 0o600, flag: "a" });

  try {
    const release = await lockfile.lock(target, {
      stale: 10_000,
      update: 5_000,
      retries: 0,
      realpath: false,
    });

    return { release };
  } catch (error) {
    if (errorCodeOf(error) === "ELOCKED") {
      throw new ControlError(409, `已有 pi-botx 进程在运行：${dataDir}`);
    }

    throw error;
  }
}

function errorCodeOf(error: unknown): string | undefined {
  return typeof error === "object" && error !== null && "code" in error
    ? String(error.code)
    : undefined;
}
