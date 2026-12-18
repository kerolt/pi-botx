import { constants } from "node:fs";
import { access, open, stat } from "node:fs/promises";
import { ControlError } from "../control/errors.ts";

/** 读取会话文件首个记录的字节上限，足够判断文件类型。 */
const HEADER_BYTES = 8192;

/**
 * 校验一个路径可以作为 Pi 会话文件挂载：必须是可读的普通文件，
 * 且首行是可解析的 JSON 记录（`type` 为 `session`）。
 */
export async function assertPiSessionFile(path: string): Promise<void> {
  let info: Awaited<ReturnType<typeof stat>>;

  try {
    info = await stat(path);
  } catch (error) {
    if (typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT") {
      throw new ControlError(400, `会话文件不存在：${path}`, { cause: error });
    }

    throw error;
  }

  if (!info.isFile()) {
    throw new ControlError(400, `会话文件不是普通文件：${path}`);
  }

  try {
    await access(path, constants.R_OK);
  } catch {
    throw new ControlError(400, `会话文件不可读：${path}`);
  }

  const raw = await readHead(path);
  const [firstLine] = raw.split("\n");

  if (firstLine === undefined || firstLine.trim() === "") {
    throw new ControlError(400, `会话文件为空，不是 Pi 会话文件：${path}`);
  }

  let header: unknown;

  try {
    header = JSON.parse(firstLine);
  } catch {
    throw new ControlError(400, `会话文件首行不是 JSON，不是 Pi 会话文件：${path}`);
  }

  if (
    typeof header !== "object" ||
    header === null ||
    !("type" in header) ||
    header.type !== "session"
  ) {
    throw new ControlError(400, `会话文件缺少 session 头部，不是 Pi 会话文件：${path}`);
  }
}

async function readHead(path: string): Promise<string> {
  const handle = await open(path, "r");

  try {
    const buffer = Buffer.alloc(HEADER_BYTES);
    const { bytesRead } = await handle.read(buffer, 0, HEADER_BYTES, 0);

    return buffer.subarray(0, bytesRead).toString("utf8");
  } finally {
    await handle.close();
  }
}
