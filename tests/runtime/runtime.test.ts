import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { RuntimeError } from "../../src/core/runtime/errors.ts";
import { PiRuntime } from "../../src/core/runtime/runtime.ts";
import type { SessionHandle } from "../../src/core/runtime/session-handle.ts";
import { botFor, persona, targetKey } from "./fixtures.ts";
import { createRuntimeEnv, type RuntimeTestEnv, removeRuntimeEnv } from "./helpers.ts";

let env: RuntimeTestEnv;
let runtime: PiRuntime;
let handles: SessionHandle[];

beforeEach(async () => {
  env = await createRuntimeEnv();
  runtime = await PiRuntime.create({ agentDir: env.agentDir, sessionDir: env.sessionDir });
  handles = [];
});

afterEach(async () => {
  for (const handle of handles) {
    handle.dispose();
  }
  await removeRuntimeEnv(env);
});

async function openSession(overrides: Parameters<typeof botFor>[1] = {}): Promise<SessionHandle> {
  const handle = await runtime.openSession({
    bot: botFor(env.workspace, overrides),
    targetKey,
    persona,
  });
  handles.push(handle);

  return handle;
}

describe("PiRuntime", () => {
  it("没有凭据也能创建会话并选择默认模型", async () => {
    const handle = await openSession();

    expect(handle.session).toBeDefined();
    expect(handle.model).toBeDefined();
    expect(handle.sessionFile?.startsWith(runtime.sessionDir)).toBe(true);
  });

  it("所有会话共享同一个 ModelRuntime", async () => {
    const first = await openSession();
    const second = await openSession();

    expect(first.session.modelRuntime).toBe(runtime.modelRuntime);
    expect(second.session.modelRuntime).toBe(runtime.modelRuntime);
  });

  it("Bot 指定模型时按 provider 与 id 解析", async () => {
    const model = runtime.modelRuntime.getModels()[0];

    if (model === undefined) {
      throw new Error("静态模型目录为空");
    }

    const handle = await openSession({
      model: { provider: model.provider, id: model.id },
    });

    expect(handle.model).toEqual({ provider: model.provider, id: model.id });
  });

  it("Bot 指定的模型不可用时直接报错", async () => {
    await expect(
      runtime.openSession({
        bot: botFor(env.workspace, { model: { provider: "pi-im", id: "missing-model" } }),
        targetKey,
        persona,
      }),
    ).rejects.toThrow(RuntimeError);
    await expect(
      runtime.openSession({
        bot: botFor(env.workspace, { model: { provider: "pi-im", id: "missing-model" } }),
        targetKey,
        persona,
      }),
    ).rejects.toThrow("模型不可用：pi-im/missing-model");
  });

  it("按指定会话目录保存会话文件", async () => {
    const customRuntime = await PiRuntime.create({
      agentDir: env.agentDir,
      sessionDir: `${env.agentDir}/custom-sessions`,
    });
    const handle = await customRuntime.openSession({
      bot: botFor(env.workspace),
      targetKey,
      persona,
    });

    expect(handle.sessionFile?.startsWith(`${env.agentDir}/custom-sessions`)).toBe(true);

    handle.dispose();
  });

  it("恢复会话时按传入工作区重新打开，保留同一个会话文件", async () => {
    const other = join(env.root, "other-workspace");

    await mkdir(other, { recursive: true });

    const created = await openSession();
    created.session.sessionManager.appendMessage({
      role: "user",
      content: [{ type: "text", text: "旧会话内容" }],
      timestamp: Date.now(),
    });

    const sessionFile = created.sessionFile;

    if (sessionFile === undefined) {
      throw new Error("会话文件未生成");
    }

    expect(created.session.sessionManager.getCwd()).toBe(env.workspace);

    const reopened = await runtime.openSession({
      bot: botFor(env.workspace),
      targetKey,
      persona,
      sessionFile,
      cwd: other,
    });

    handles.push(reopened);

    expect(reopened.sessionFile).toBe(sessionFile);
    expect(reopened.session.sessionManager.getCwd()).toBe(other);
  });
});
