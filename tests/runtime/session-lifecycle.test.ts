import { readFile } from "node:fs/promises";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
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

async function openSession(sessionFile?: string): Promise<SessionHandle> {
  const handle = await runtime.openSession({
    bot: botFor(env.workspace),
    targetKey,
    persona,
    ...(sessionFile === undefined ? {} : { sessionFile }),
  });
  handles.push(handle);

  return handle;
}

function appendUserMessage(handle: SessionHandle, text: string): void {
  handle.session.sessionManager.appendMessage({
    role: "user",
    content: [{ type: "text", text }],
    timestamp: Date.now(),
  });
}

describe("会话文件", () => {
  it("写入消息后创建会话文件", async () => {
    const handle = await openSession();
    const sessionFile = handle.sessionFile;

    if (sessionFile === undefined) {
      throw new Error("会话文件路径缺失");
    }

    appendUserMessage(handle, "第一条消息");

    const lines = (await readFile(sessionFile, "utf8")).trim().split("\n");
    const header = JSON.parse(lines[0] ?? "{}") as { type?: string };

    expect(header.type).toBe("session");
    expect(lines.some((line) => line.includes("第一条消息"))).toBe(true);
  });

  it("按 sessionFile 恢复已有会话", async () => {
    const handle = await openSession();
    const sessionFile = handle.sessionFile;
    const sessionId = handle.sessionId;

    if (sessionFile === undefined) {
      throw new Error("会话文件路径缺失");
    }

    appendUserMessage(handle, "需要恢复的消息");
    handle.dispose();

    const reopened = await openSession(sessionFile);

    expect(reopened.sessionFile).toBe(sessionFile);
    expect(reopened.sessionId).toBe(sessionId);
    expect(reopened.session.state.messages.map((message) => message.role)).toEqual(["user"]);
  });

  it("恢复会话时保留会话内切换的模型", async () => {
    const models = runtime.modelRuntime.getModels();
    const first = models[0];
    const second = models.find(
      (model) => first !== undefined && model.provider === first.provider && model.id !== first.id,
    );

    if (first === undefined || second === undefined) {
      throw new Error("缺少用于测试的模型");
    }

    await runtime.modelRuntime.setRuntimeApiKey(first.provider, "test-key");

    const firstHandle = await runtime.openSession({
      bot: botFor(env.workspace, { model: { provider: first.provider, id: first.id } }),
      targetKey,
      persona,
    });
    handles.push(firstHandle);

    expect(firstHandle.model).toEqual({ provider: first.provider, id: first.id });

    appendUserMessage(firstHandle, "切换模型前的消息");
    await firstHandle.setModel(second.provider, second.id);
    expect(firstHandle.model).toEqual({ provider: second.provider, id: second.id });

    const sessionFile = firstHandle.sessionFile;

    if (sessionFile === undefined) {
      throw new Error("会话文件路径缺失");
    }

    firstHandle.dispose();

    const reopened = await runtime.openSession({
      bot: botFor(env.workspace, { model: { provider: first.provider, id: first.id } }),
      targetKey,
      persona,
      sessionFile,
    });
    handles.push(reopened);

    expect(reopened.model).toEqual({ provider: second.provider, id: second.id });
  });
});

describe("事件订阅", () => {
  it("取消订阅后断开 SDK 事件订阅", async () => {
    const handle = await openSession();
    const received: string[] = [];
    const unsubscribeA = handle.subscribe((event) => received.push(`a:${event.type}`));
    const unsubscribeB = handle.subscribe((event) => received.push(`b:${event.type}`));

    expect(handle.subscriberCount).toBe(2);
    expect(handle.isSubscribed).toBe(true);

    unsubscribeA();
    expect(handle.subscriberCount).toBe(1);
    expect(handle.isSubscribed).toBe(true);

    unsubscribeB();
    expect(handle.subscriberCount).toBe(0);
    expect(handle.isSubscribed).toBe(false);

    unsubscribeB();
    expect(handle.subscriberCount).toBe(0);
  });

  it("dispose 后清空订阅", async () => {
    const handle = await openSession();
    handle.subscribe(() => {});

    expect(handle.subscriberCount).toBe(1);

    handle.dispose();

    expect(handle.subscriberCount).toBe(0);
    expect(handle.isSubscribed).toBe(false);
  });
});
