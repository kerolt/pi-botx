import { describe, expect, it } from "vitest";
import {
  defaultPiImConfig,
  PiImConfigSchema,
  parsePiImConfig,
  resolveJobsConfig,
} from "../../src/core/config/schema.js";
import { botConfig } from "./fixtures.js";

const validConfig = {
  schemaVersion: 1,
  runtime: { maxConcurrentTurns: 8 },
  bots: [botConfig],
};

describe("defaultPiImConfig", () => {
  it("默认配置通过自身校验", () => {
    const config = defaultPiImConfig();

    expect(parsePiImConfig(config)).toEqual(config);
    expect(config.schemaVersion).toBe(1);
    expect(config.runtime.maxConcurrentTurns).toBe(4);
    expect(config.runtime.extensions).toEqual([]);
    expect(config.bots).toEqual([]);
  });
});

describe("PiImConfig", () => {
  it("接受完整配置", () => {
    expect(parsePiImConfig(validConfig)).toEqual(validConfig);
  });

  it("接受省略模型的 Bot", () => {
    const { model: _model, ...withoutModel } = botConfig;
    const config = { ...validConfig, bots: [withoutModel] };

    expect(parsePiImConfig(config).bots[0]?.model).toBeUndefined();
  });

  it("拒绝其它版本号", () => {
    expect(() => parsePiImConfig({ ...validConfig, schemaVersion: 2 })).toThrow(
      "PiImConfig 校验失败",
    );
  });

  it("拒绝超出范围的并发上限", () => {
    for (const maxConcurrentTurns of [0, 65]) {
      expect(() => parsePiImConfig({ ...validConfig, runtime: { maxConcurrentTurns } })).toThrow(
        "PiImConfig 校验失败",
      );
    }
  });

  it("拒绝缺少运行时配置", () => {
    const { runtime: _runtime, ...withoutRuntime } = validConfig;

    expect(() => parsePiImConfig(withoutRuntime)).toThrow("PiImConfig 校验失败");
  });

  it("拒绝未知顶层字段", () => {
    expect(() => parsePiImConfig({ ...validConfig, logging: { level: "debug" } })).toThrow(
      "PiImConfig 校验失败",
    );
  });

  it("接受省略 runtime.jobs 的旧配置", () => {
    const config = parsePiImConfig(validConfig);

    expect(config.runtime.jobs).toBeUndefined();
    expect(config.schemaVersion).toBe(1);
    expect(resolveJobsConfig(config.runtime)).toEqual({
      enabled: true,
      maxJobsPerBot: 20,
      minIntervalMinutes: 5,
      defaultTimezone: "Asia/Shanghai",
      catchUpMinutes: 15,
      maxConcurrentRuns: 2,
    });
  });

  it("接受部分 runtime.jobs 并补齐默认值", () => {
    const config = parsePiImConfig({
      ...validConfig,
      runtime: { maxConcurrentTurns: 8, jobs: { maxJobsPerBot: 3, catchUpMinutes: 0 } },
    });

    expect(resolveJobsConfig(config.runtime)).toEqual({
      enabled: true,
      maxJobsPerBot: 3,
      minIntervalMinutes: 5,
      defaultTimezone: "Asia/Shanghai",
      catchUpMinutes: 0,
      maxConcurrentRuns: 2,
    });
  });

  it("拒绝 runtime.jobs 中的未知字段", () => {
    expect(() =>
      parsePiImConfig({
        ...validConfig,
        runtime: { maxConcurrentTurns: 8, jobs: { unknown: true } },
      }),
    ).toThrow("PiImConfig 校验失败");
  });

  it("拒绝不合法的 Bot", () => {
    const config = { ...validConfig, bots: [{ ...botConfig, workspace: "relative/path" }] };

    expect(() => parsePiImConfig(config)).toThrow("PiImConfig 校验失败");
  });

  it("接受全局与 Bot 的扩展清单", () => {
    const config = parsePiImConfig({
      ...validConfig,
      runtime: { maxConcurrentTurns: 8, extensions: ["npm:@scope/pi-shared", "extensions/a.ts"] },
      bots: [{ ...botConfig, extensions: ["extensions/b.ts"] }],
    });

    expect(config.runtime.extensions).toEqual(["npm:@scope/pi-shared", "extensions/a.ts"]);
    expect(config.bots[0]?.extensions).toEqual(["extensions/b.ts"]);
  });

  it("接受省略扩展清单的配置", () => {
    const config = parsePiImConfig({ ...validConfig, runtime: { maxConcurrentTurns: 8 } });

    expect(config.runtime.extensions).toBeUndefined();
    expect(config.bots[0]?.extensions).toBeUndefined();
  });

  it("拒绝不合法的扩展清单项", () => {
    for (const extensions of [[""], [" "], ["x".repeat(257)]]) {
      expect(() =>
        parsePiImConfig({
          ...validConfig,
          runtime: { maxConcurrentTurns: 8, extensions },
        }),
      ).toThrow("PiImConfig 校验失败");
    }

    expect(() =>
      parsePiImConfig({
        ...validConfig,
        runtime: { maxConcurrentTurns: 8, extensions: [1] },
      }),
    ).toThrow("PiImConfig 校验失败");
  });

  it("拒绝超过 64 项的扩展清单", () => {
    const extensions = Array.from({ length: 65 }, (_, index) => `extensions/${index}.ts`);

    expect(() =>
      parsePiImConfig({
        ...validConfig,
        runtime: { maxConcurrentTurns: 8, extensions },
      }),
    ).toThrow("PiImConfig 校验失败");
  });

  it("Schema 可以直接作为 JSON Schema 导出", () => {
    expect(PiImConfigSchema.type).toBe("object");
  });
});
