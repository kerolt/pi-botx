import { type Static, Type } from "typebox";
import { createParser } from "../contracts/validation.ts";
import { BotSchema, ExtensionPatternSchema } from "../domain/bot.ts";

/** 配置文件格式版本。字段含义变化时递增。 */
export const CONFIG_SCHEMA_VERSION = 1;

/** 网关运行时限制。全局并发上限同时约束模型请求与工具执行。 */
export const RuntimeConfigSchema = Type.Object(
  {
    maxConcurrentTurns: Type.Integer({ minimum: 1, maximum: 64 }),
    /**
     * 全局扩展清单，所有 Bot 默认加载。
     * 省略或为空表示不限制，沿用 Pi 全局资源。
     */
    extensions: Type.Optional(Type.Array(ExtensionPatternSchema, { maxItems: 64 })),
    /** 定时任务。字段均可省略，缺省时使用 `resolveJobsConfig()` 的默认值。 */
    jobs: Type.Optional(
      Type.Object(
        {
          enabled: Type.Optional(Type.Boolean()),
          maxJobsPerBot: Type.Optional(Type.Integer({ minimum: 1, maximum: 512 })),
          minIntervalMinutes: Type.Optional(Type.Integer({ minimum: 1, maximum: 10080 })),
          defaultTimezone: Type.Optional(Type.String({ minLength: 1, maxLength: 128 })),
          catchUpMinutes: Type.Optional(Type.Integer({ minimum: 0, maximum: 10080 })),
          maxConcurrentRuns: Type.Optional(Type.Integer({ minimum: 1, maximum: 64 })),
        },
        { additionalProperties: false },
      ),
    ),
    /** 生命周期提示。字段均可省略，缺省时使用 `resolveLifecycleConfig()` 的默认值。 */
    lifecycle: Type.Optional(
      Type.Object(
        {
          notifyOnExit: Type.Optional(Type.Boolean()),
          notifyOnStart: Type.Optional(Type.Boolean()),
          cooldownSeconds: Type.Optional(Type.Integer({ minimum: 0, maximum: 86400 })),
        },
        { additionalProperties: false },
      ),
    ),
  },
  { additionalProperties: false },
);

export type RuntimeConfig = Static<typeof RuntimeConfigSchema>;

/** 定时任务配置的生效值，字段全部必填。 */
export interface ResolvedJobsConfig {
  enabled: boolean;
  maxJobsPerBot: number;
  minIntervalMinutes: number;
  defaultTimezone: string;
  catchUpMinutes: number;
  maxConcurrentRuns: number;
}

const JOBS_DEFAULTS: ResolvedJobsConfig = {
  enabled: true,
  maxJobsPerBot: 20,
  minIntervalMinutes: 5,
  defaultTimezone: "Asia/Shanghai",
  catchUpMinutes: 15,
  maxConcurrentRuns: 2,
};

/** 把可选的 `runtime.jobs` 展开为完整配置。 */
export function resolveJobsConfig(runtime: RuntimeConfig): ResolvedJobsConfig {
  const jobs = runtime.jobs;

  return {
    enabled: jobs?.enabled ?? JOBS_DEFAULTS.enabled,
    maxJobsPerBot: jobs?.maxJobsPerBot ?? JOBS_DEFAULTS.maxJobsPerBot,
    minIntervalMinutes: jobs?.minIntervalMinutes ?? JOBS_DEFAULTS.minIntervalMinutes,
    defaultTimezone: jobs?.defaultTimezone ?? JOBS_DEFAULTS.defaultTimezone,
    catchUpMinutes: jobs?.catchUpMinutes ?? JOBS_DEFAULTS.catchUpMinutes,
    maxConcurrentRuns: jobs?.maxConcurrentRuns ?? JOBS_DEFAULTS.maxConcurrentRuns,
  };
}

/** 生命周期提示配置的生效值，字段全部必填。 */
export interface ResolvedLifecycleConfig {
  notifyOnExit: boolean;
  notifyOnStart: boolean;
  cooldownSeconds: number;
}

const LIFECYCLE_DEFAULTS: ResolvedLifecycleConfig = {
  notifyOnExit: true,
  notifyOnStart: true,
  cooldownSeconds: 300,
};

/** 把可选的 `runtime.lifecycle` 展开为完整配置。 */
export function resolveLifecycleConfig(runtime: RuntimeConfig): ResolvedLifecycleConfig {
  const lifecycle = runtime.lifecycle;

  return {
    notifyOnExit: lifecycle?.notifyOnExit ?? LIFECYCLE_DEFAULTS.notifyOnExit,
    notifyOnStart: lifecycle?.notifyOnStart ?? LIFECYCLE_DEFAULTS.notifyOnStart,
    cooldownSeconds: lifecycle?.cooldownSeconds ?? LIFECYCLE_DEFAULTS.cooldownSeconds,
  };
}

/**
 * `dataDir/config.json` 的内容。
 * 普通配置只保存机器人配置和运行时限制，凭据值存放在独立的凭据文件。
 */
export const PiImConfigSchema = Type.Object(
  {
    schemaVersion: Type.Literal(CONFIG_SCHEMA_VERSION),
    runtime: RuntimeConfigSchema,
    bots: Type.Array(BotSchema, { maxItems: 64 }),
  },
  { additionalProperties: false },
);

export type PiImConfig = Static<typeof PiImConfigSchema>;

export const parsePiImConfig = createParser(PiImConfigSchema, "PiImConfig");

/** 默认配置：没有机器人，并发上限为 4。 */
export function defaultPiImConfig(): PiImConfig {
  return {
    schemaVersion: CONFIG_SCHEMA_VERSION,
    runtime: { maxConcurrentTurns: 4, extensions: [] },
    bots: [],
  };
}
