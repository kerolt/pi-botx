import { readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { writeFileAtomic } from "../config/atomic.ts";
import type { LifecycleNotice } from "../contracts/notice.ts";
import type { LifecycleEventRecord } from "../state/types.ts";
import { formatDisplayTimestamp } from "../time.ts";

export const GRACEFUL_STOP_MARKER_FILE = "graceful-stop.json";

/** 正常退出类型常量。 */
export const GRACEFUL_STOP_REASON = "graceful_stop";

/** 归类后的退出原因。 */
export type ExitReason =
  | "graceful_stop"
  | "oom_kill"
  | "stop_timeout"
  | "signal"
  | "crash"
  | "unexpected_exit";

/** 归类后的启动原因。 */
export type StartReason = "initial_start" | "normal_restart" | "abnormal_recovery";

/** 优雅停止时写入的标记文件内容。 */
export interface GracefulStopMarker {
  invocationId?: string;
  pid: number;
  signal: string;
  stoppedAt: string;
}

/** systemd `ExecStopPost` 传入的退出上下文。 */
export interface ExitContext {
  serviceResult?: string;
  exitCode?: string;
  exitStatus?: string;
  invocationId?: string;
}

/** 退出判定结果。 */
export interface ExitClassification {
  reason: ExitReason;
  abnormal: boolean;
  detail: string;
}

/** 返回优雅停止标记文件的绝对路径。 */
export function gracefulStopMarkerPath(dataDir: string): string {
  return join(dataDir, GRACEFUL_STOP_MARKER_FILE);
}

/** 原子写入优雅停止标记文件，供 `ExecStopPost` 识别正常停止。 */
export async function writeGracefulStopMarker(
  dataDir: string,
  marker: GracefulStopMarker,
): Promise<void> {
  await writeFileAtomic(
    gracefulStopMarkerPath(dataDir),
    `${JSON.stringify(marker, null, 2)}\n`,
    0o600,
  );
}

/** 清理可能残留的优雅停止标记文件。 */
export async function clearGracefulStopMarker(dataDir: string): Promise<void> {
  await rm(gracefulStopMarkerPath(dataDir), { force: true });
}

/** 读取并立即删除优雅停止标记文件；不存在或内容非法时返回 undefined。 */
export async function consumeGracefulStopMarker(
  dataDir: string,
): Promise<GracefulStopMarker | undefined> {
  const path = gracefulStopMarkerPath(dataDir);
  let raw: string;

  try {
    raw = await readFile(path, "utf8");
  } catch (error) {
    if (isMissingFile(error)) {
      return undefined;
    }

    throw error;
  }

  await rm(path, { force: true });

  return parseGracefulStopMarker(raw);
}

/** 从环境变量提取 systemd 退出上下文。 */
export function exitContextFromEnv(env: NodeJS.ProcessEnv = process.env): ExitContext {
  const serviceResult = nonEmpty(env.SERVICE_RESULT);
  const exitCode = nonEmpty(env.EXIT_CODE);
  const exitStatus = nonEmpty(env.EXIT_STATUS);
  const invocationId = nonEmpty(env.INVOCATION_ID);

  return {
    ...(serviceResult === undefined ? {} : { serviceResult }),
    ...(exitCode === undefined ? {} : { exitCode }),
    ...(exitStatus === undefined ? {} : { exitStatus }),
    ...(invocationId === undefined ? {} : { invocationId }),
  };
}

/** 结合 systemd 退出上下文与优雅停止标记判定退出类型。 */
export function classifyExitEvent(
  context: ExitContext,
  marker: GracefulStopMarker | undefined,
): ExitClassification {
  const result = context.serviceResult;
  const exitCode = context.exitCode;
  const exitStatus = context.exitStatus;

  if (result === "oom-kill") {
    return {
      reason: "oom_kill",
      abnormal: true,
      detail: "内存不足被系统终止（OOM）",
    };
  }

  if (result === "timeout") {
    return {
      reason: "stop_timeout",
      abnormal: true,
      detail: "停止超时被 systemd 强制终止",
    };
  }

  if (
    result === "signal" ||
    result === "core-dump" ||
    exitCode === "killed" ||
    exitCode === "dumped"
  ) {
    const suffix = exitStatus === undefined ? "" : `（信号 ${exitStatus}）`;

    return {
      reason: "signal",
      abnormal: true,
      detail: `收到未捕获信号终止${suffix}`,
    };
  }

  if (result === "exit-code" || (exitStatus !== undefined && exitStatus !== "0")) {
    const suffix = exitStatus === undefined ? "" : `（退出码 ${exitStatus}）`;

    return {
      reason: "crash",
      abnormal: true,
      detail: `进程异常退出${suffix}`,
    };
  }

  if (
    result === "success" &&
    (exitStatus === undefined || exitStatus === "0") &&
    markerMatchesInvocation(marker, context.invocationId)
  ) {
    const signal = marker?.signal;

    return {
      reason: GRACEFUL_STOP_REASON,
      abnormal: false,
      detail: signal === undefined ? "服务已正常停止" : `服务收到 ${signal} 后正常停止`,
    };
  }

  const rawInfo = [result, exitCode, exitStatus].filter((item) => item !== undefined).join("/");

  return {
    reason: "unexpected_exit",
    abnormal: true,
    detail: rawInfo === "" ? "进程在未走优雅关闭流程时结束" : `进程意外结束（${rawInfo}）`,
  };
}

/** 把 ISO 时间格式化为面向用户阅读的展示时间（默认 UTC+8）。 */
export function formatNoticeTimestamp(isoTimestamp: string, timeZone?: string): string {
  return formatDisplayTimestamp(isoTimestamp, timeZone);
}

/** 构造退出生命周期提示。 */
export function buildExitNotice(
  classification: ExitClassification,
  occurredAt: string,
  timeZone?: string,
): LifecycleNotice {
  const displayTime = formatNoticeTimestamp(occurredAt, timeZone);

  if (!classification.abnormal) {
    return {
      kind: "exit",
      reason: classification.reason,
      occurredAt,
      title: "PIMO 已停止运行",
      lines: [
        "服务已正常停止，当前暂时无法响应消息。",
        `停止说明：${classification.detail}`,
        `发生时间：${displayTime}`,
      ],
    };
  }

  return {
    kind: "exit",
    reason: classification.reason,
    occurredAt,
    title: "PIMO 异常退出",
    lines: [
      "服务发生异常退出，当前暂时无法响应消息，systemd 将自动尝试重启。",
      `退出原因：${classification.detail}`,
      `发生时间：${displayTime}`,
    ],
  };
}

/** 结合上一次退出事件判定启动原因并构造启动提示。 */
export function buildStartNotice(
  lastExit: LifecycleEventRecord | undefined,
  occurredAt: string,
  timeZone?: string,
): { reason: StartReason; notice: LifecycleNotice } {
  const displayTime = formatNoticeTimestamp(occurredAt, timeZone);

  if (lastExit === undefined) {
    return {
      reason: "initial_start",
      notice: {
        kind: "start",
        reason: "initial_start",
        occurredAt,
        title: "PIMO 已启动并就绪",
        lines: ["服务已完成启动并恢复渠道连接，可以正常对话。", `恢复时间：${displayTime}`],
      },
    };
  }

  const lastExitTime = formatNoticeTimestamp(lastExit.occurredAt, timeZone);

  if (lastExit.reason === GRACEFUL_STOP_REASON) {
    return {
      reason: "normal_restart",
      notice: {
        kind: "start",
        reason: "normal_restart",
        occurredAt,
        title: "PIMO 已恢复运行",
        lines: [
          "正常重启完成，渠道连接与调度已恢复，可以继续对话。",
          `上次停止时间：${lastExitTime}`,
          `恢复时间：${displayTime}`,
        ],
      },
    };
  }

  const exitSummary = lastExit.detail ?? exitReasonLabel(lastExit.reason);

  return {
    reason: "abnormal_recovery",
    notice: {
      kind: "start",
      reason: "abnormal_recovery",
      occurredAt,
      title: "PIMO 已从异常退出恢复",
      lines: [
        "服务在异常退出后已重新启动并恢复渠道连接，可以继续对话。",
        `上次退出原因：${exitSummary}`,
        `上次退出时间：${lastExitTime}`,
        `恢复时间：${displayTime}`,
      ],
    },
  };
}

/** 返回退出原因的可读中文标签。 */
export function exitReasonLabel(reason: string): string {
  switch (reason) {
    case "graceful_stop":
      return "正常停止";
    case "oom_kill":
      return "内存不足被系统终止（OOM）";
    case "stop_timeout":
      return "停止超时被强制终止";
    case "signal":
      return "收到未捕获信号终止";
    case "crash":
      return "进程异常退出";
    case "unexpected_exit":
      return "进程意外结束";
    default:
      return reason;
  }
}

function markerMatchesInvocation(
  marker: GracefulStopMarker | undefined,
  invocationId: string | undefined,
): boolean {
  if (marker === undefined) {
    return false;
  }

  if (invocationId === undefined) {
    return marker.invocationId === undefined;
  }

  return marker.invocationId === invocationId;
}

function parseGracefulStopMarker(raw: string): GracefulStopMarker | undefined {
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;

    if (
      typeof parsed !== "object" ||
      parsed === null ||
      typeof parsed.pid !== "number" ||
      typeof parsed.signal !== "string" ||
      typeof parsed.stoppedAt !== "string"
    ) {
      return undefined;
    }

    const invocationId =
      typeof parsed.invocationId === "string" && parsed.invocationId !== ""
        ? parsed.invocationId
        : undefined;

    return {
      ...(invocationId === undefined ? {} : { invocationId }),
      pid: parsed.pid,
      signal: parsed.signal,
      stoppedAt: parsed.stoppedAt,
    };
  } catch {
    return undefined;
  }
}

function nonEmpty(value: string | undefined): string | undefined {
  if (value === undefined) {
    return undefined;
  }

  const trimmed = value.trim();
  return trimmed === "" ? undefined : trimmed;
}

function isMissingFile(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT";
}
