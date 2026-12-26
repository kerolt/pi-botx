import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  buildExitNotice,
  buildStartNotice,
  classifyExitEvent,
  clearGracefulStopMarker,
  consumeGracefulStopMarker,
  exitContextFromEnv,
  formatNoticeTimestamp,
  writeGracefulStopMarker,
} from "../../src/core/lifecycle/event.ts";

let root: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "pimo-lifecycle-event-"));
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

describe("优雅停止标记文件", () => {
  it("写入、消费一次后自动删除", async () => {
    await writeGracefulStopMarker(root, {
      invocationId: "inv-1",
      pid: 1234,
      signal: "SIGTERM",
      stoppedAt: "2026-12-26T04:00:00.000Z",
    });

    const first = await consumeGracefulStopMarker(root);
    const second = await consumeGracefulStopMarker(root);

    expect(first).toEqual({
      invocationId: "inv-1",
      pid: 1234,
      signal: "SIGTERM",
      stoppedAt: "2026-12-26T04:00:00.000Z",
    });
    expect(second).toBeUndefined();
  });

  it("清理残留标记幂等", async () => {
    await writeGracefulStopMarker(root, {
      pid: 100,
      signal: "SIGINT",
      stoppedAt: "2026-12-26T04:00:00.000Z",
    });

    await clearGracefulStopMarker(root);
    await clearGracefulStopMarker(root);

    expect(await consumeGracefulStopMarker(root)).toBeUndefined();
  });
});

describe("退出类型判定", () => {
  it("SERVICE_RESULT=success 且匹配优雅停止标记时判为 graceful_stop", () => {
    const result = classifyExitEvent(
      { serviceResult: "success", exitCode: "exited", exitStatus: "0", invocationId: "inv-1" },
      {
        invocationId: "inv-1",
        pid: 42,
        signal: "SIGTERM",
        stoppedAt: "2026-12-26T04:00:00.000Z",
      },
    );

    expect(result.reason).toBe("graceful_stop");
    expect(result.abnormal).toBe(false);
    expect(result.detail).toContain("SIGTERM");
  });

  it("标记文件的 INVOCATION_ID 不一致时不判为正常停止", () => {
    const result = classifyExitEvent(
      { serviceResult: "success", exitCode: "exited", exitStatus: "0", invocationId: "inv-2" },
      {
        invocationId: "inv-1",
        pid: 42,
        signal: "SIGTERM",
        stoppedAt: "2026-12-26T04:00:00.000Z",
      },
    );

    expect(result.reason).toBe("unexpected_exit");
    expect(result.abnormal).toBe(true);
  });

  it("区分 oom-kill、timeout、signal、exit-code 与无标记的 success", () => {
    expect(classifyExitEvent({ serviceResult: "oom-kill" }, undefined)).toMatchObject({
      reason: "oom_kill",
      abnormal: true,
    });

    expect(classifyExitEvent({ serviceResult: "timeout" }, undefined)).toMatchObject({
      reason: "stop_timeout",
      abnormal: true,
    });

    expect(
      classifyExitEvent(
        { serviceResult: "signal", exitCode: "killed", exitStatus: "KILL" },
        undefined,
      ),
    ).toMatchObject({
      reason: "signal",
      abnormal: true,
    });

    expect(
      classifyExitEvent(
        { serviceResult: "exit-code", exitCode: "exited", exitStatus: "1" },
        undefined,
      ),
    ).toMatchObject({
      reason: "crash",
      abnormal: true,
    });

    expect(
      classifyExitEvent(
        { serviceResult: "success", exitCode: "exited", exitStatus: "0" },
        undefined,
      ),
    ).toMatchObject({
      reason: "unexpected_exit",
      abnormal: true,
    });
  });

  it("从环境变量读取 systemd 退出上下文", () => {
    expect(
      exitContextFromEnv({
        SERVICE_RESULT: "exit-code",
        EXIT_CODE: "exited",
        EXIT_STATUS: "1",
        INVOCATION_ID: "abc123",
      }),
    ).toEqual({
      serviceResult: "exit-code",
      exitCode: "exited",
      exitStatus: "1",
      invocationId: "abc123",
    });
  });
});

describe("提示文案组装", () => {
  const occurredAt = "2026-12-26T04:05:00.000Z";

  it("按指定时区格式化面向用户展示的时间", () => {
    expect(formatNoticeTimestamp(occurredAt, "Asia/Shanghai")).toBe("2026-12-26 12:05:00");
    expect(formatNoticeTimestamp(occurredAt, "UTC")).toBe("2026-12-26 04:05:00");
    expect(formatNoticeTimestamp("invalid-time", "Asia/Shanghai")).toBe("invalid-time");
  });

  it("区分正常停止与异常退出文案", () => {
    const graceful = buildExitNotice(
      { reason: "graceful_stop", abnormal: false, detail: "服务收到 SIGTERM 后正常停止" },
      occurredAt,
      "Asia/Shanghai",
    );
    const crash = buildExitNotice(
      { reason: "crash", abnormal: true, detail: "进程异常退出（退出码 1）" },
      occurredAt,
      "Asia/Shanghai",
    );

    expect(graceful.kind).toBe("exit");
    expect(graceful.occurredAt).toBe(occurredAt);
    expect(graceful.title).toContain("已停止");
    expect(graceful.lines.join("\n")).toContain("2026-12-26 12:05:00");
    expect(crash.title).toContain("异常退出");
    expect(crash.lines.join("\n")).toContain("退出码 1");
  });

  it("启动提示结合上次退出事件区分首次启动、正常重启与异常恢复", () => {
    const initial = buildStartNotice(undefined, occurredAt, "Asia/Shanghai");
    expect(initial.reason).toBe("initial_start");
    expect(initial.notice.title).toContain("已启动");
    expect(initial.notice.lines.join("\n")).toContain("2026-12-26 12:05:00");

    const normal = buildStartNotice(
      {
        id: "e1",
        kind: "exit",
        reason: "graceful_stop",
        occurredAt: "2026-12-26T04:00:00.000Z",
        decision: "sent",
        targetCount: 1,
        deliveredCount: 1,
        failedCount: 0,
        unknownCount: 0,
      },
      occurredAt,
      "Asia/Shanghai",
    );
    expect(normal.reason).toBe("normal_restart");
    expect(normal.notice.lines.join("\n")).toContain("正常重启");
    expect(normal.notice.lines.join("\n")).toContain("2026-12-26 12:00:00");

    const recovery = buildStartNotice(
      {
        id: "e2",
        kind: "exit",
        reason: "oom_kill",
        occurredAt: "2026-12-26T04:00:00.000Z",
        decision: "sent",
        targetCount: 1,
        deliveredCount: 1,
        failedCount: 0,
        unknownCount: 0,
        detail: "内存不足被系统终止（OOM）",
      },
      occurredAt,
      "Asia/Shanghai",
    );
    expect(recovery.reason).toBe("abnormal_recovery");
    expect(recovery.notice.title).toContain("异常退出恢复");
    expect(recovery.notice.lines.join("\n")).toContain("OOM");
    expect(recovery.notice.lines.join("\n")).toContain("2026-12-26 12:00:00");
  });
});
