import { describe, expect, it } from "vitest";
import {
  assertTimezone,
  JobError,
  nextOccurrence,
  parseJobSchedule,
} from "../../src/core/jobs/schedule.ts";

const now = new Date("2026-12-10T00:00:00.000Z");

describe("时间表达式", () => {
  it("五段 cron 按 IANA 时区计算下一次触发", () => {
    const schedule = parseJobSchedule({
      expression: "0 9 * * 1-5",
      timezone: "Asia/Shanghai",
      minIntervalMinutes: 5,
      now,
    });

    expect(schedule.kind).toBe("cron");
    expect(nextOccurrence(schedule, now)?.toISOString()).toBe("2026-12-10T01:00:00.000Z");
  });

  it("拒绝六段 cron", () => {
    expect(() =>
      parseJobSchedule({
        expression: "0 0 9 * * 1-5",
        timezone: "UTC",
        minIntervalMinutes: 5,
        now,
      }),
    ).toThrow(JobError);
  });

  it("拒绝非法 cron 与非法时区", () => {
    expect(() =>
      parseJobSchedule({
        expression: "0 9 * * nope",
        timezone: "UTC",
        minIntervalMinutes: 5,
        now,
      }),
    ).toThrow("无法解析 cron 表达式");

    expect(() => assertTimezone("Mars/Olympus")).toThrow("无效的 IANA 时区");
  });

  it("相邻触发间隔小于最小间隔时拒绝", () => {
    expect(() =>
      parseJobSchedule({
        expression: "* * * * *",
        timezone: "UTC",
        minIntervalMinutes: 5,
        now,
      }),
    ).toThrow("小于最小间隔 5 分钟");
  });

  it("一次性时间点按给定时区标记解释", () => {
    const schedule = parseJobSchedule({
      expression: "2026-12-10T09:00:00+08:00",
      timezone: "Asia/Shanghai",
      minIntervalMinutes: 5,
      now,
    });

    expect(schedule.kind).toBe("once");

    if (schedule.kind !== "once") {
      throw new Error("应解析为一次性任务");
    }

    expect(schedule.at.toISOString()).toBe("2026-12-10T01:00:00.000Z");
    expect(nextOccurrence(schedule, new Date("2026-12-10T02:00:00.000Z"))).toBeUndefined();
  });

  it("没有时区标记的 ISO 时间点被拒绝", () => {
    expect(() =>
      parseJobSchedule({
        expression: "2026-12-10T09:00:00",
        timezone: "UTC",
        minIntervalMinutes: 5,
        now,
      }),
    ).toThrow("无法识别的时间表达式");
  });

  it("下一次触发严格晚于给定的 occurrence", () => {
    const schedule = parseJobSchedule({
      expression: "*/5 * * * *",
      timezone: "UTC",
      minIntervalMinutes: 5,
      now,
    });
    const occurrence = "2026-12-10T00:05:00.000Z";

    expect(nextOccurrence(schedule, new Date(occurrence))?.toISOString()).toBe(
      "2026-12-10T00:10:00.000Z",
    );
  });
});
