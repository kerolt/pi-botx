/** 默认展示时区，与定时任务默认时区保持一致（UTC+8）。 */
export const DEFAULT_DISPLAY_TIMEZONE = "Asia/Shanghai";

/**
 * 把 ISO 字符串或毫秒时间戳格式化为面向用户阅读的时间字符串
 * （如 `2026-12-26 12:47:21`，默认 UTC+8）。无法解析时原样返回。
 */
export function formatDisplayTimestamp(
  value: string | number,
  timeZone: string = DEFAULT_DISPLAY_TIMEZONE,
): string {
  const millis = typeof value === "number" ? value : Date.parse(value);

  if (!Number.isFinite(millis)) {
    return String(value);
  }

  const formatter = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  });

  const parts = new Map(
    formatter.formatToParts(new Date(millis)).map((part) => [part.type, part.value]),
  );
  const year = parts.get("year");
  const month = parts.get("month");
  const day = parts.get("day");
  const hour = parts.get("hour");
  const minute = parts.get("minute");
  const second = parts.get("second");

  if (
    year === undefined ||
    month === undefined ||
    day === undefined ||
    hour === undefined ||
    minute === undefined ||
    second === undefined
  ) {
    return String(value);
  }

  return `${year}-${month}-${day} ${hour}:${minute}:${second}`;
}

/** 可选时间值的展示格式化，缺省时返回 undefined。 */
export function formatOptionalDisplayTimestamp(
  value: string | number | undefined,
  timeZone: string = DEFAULT_DISPLAY_TIMEZONE,
): string | undefined {
  return value === undefined ? undefined : formatDisplayTimestamp(value, timeZone);
}

/** 短时间展示（`HH:mm`），用于会话历史列表。 */
export function formatDisplayTimeShort(
  value: string | number,
  timeZone: string = DEFAULT_DISPLAY_TIMEZONE,
): string {
  const millis = typeof value === "number" ? value : Date.parse(value);

  if (!Number.isFinite(millis)) {
    return String(value);
  }

  const formatter = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  });
  const parts = new Map(
    formatter.formatToParts(new Date(millis)).map((part) => [part.type, part.value]),
  );
  const hour = parts.get("hour");
  const minute = parts.get("minute");

  return hour === undefined || minute === undefined ? String(value) : `${hour}:${minute}`;
}
