import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { RuntimeError } from "../../src/core/runtime/errors.ts";
import { PiRuntime } from "../../src/core/runtime/runtime.ts";
import type { SessionHandle } from "../../src/core/runtime/session-handle.ts";
import { botFor, persona, targetKey } from "./fixtures.ts";
import {
  createRuntimeEnv,
  type RuntimeTestEnv,
  removeRuntimeEnv,
  writeInputProbeExtension,
} from "./helpers.ts";

interface InputEvidence {
  text: string;
  images: Array<{ type: string; mimeType: string; data: string }>;
}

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

async function openSession(): Promise<SessionHandle> {
  const handle = await runtime.openSession({
    bot: botFor(env.workspace),
    targetKey,
    persona,
  });
  handles.push(handle);

  return handle;
}

async function readEvidence(path: string): Promise<InputEvidence> {
  return JSON.parse(await readFile(path, "utf8")) as InputEvidence;
}

describe("submit 输入", () => {
  it("把图片传给 Pi 的 input handler", async () => {
    const evidencePath = join(env.root, "input.json");
    await writeInputProbeExtension(join(env.agentDir, "extensions"), "input-probe", evidencePath);

    const handle = await openSession();
    await handle.submit("请查看截图", [{ type: "image", mimeType: "image/png", data: "aGVsbG8=" }]);

    const evidence = await readEvidence(evidencePath);

    expect(evidence.text).toBe("请查看截图");
    expect(evidence.images).toHaveLength(1);
    expect(evidence.images[0]).toEqual({
      type: "image",
      mimeType: "image/png",
      data: "aGVsbG8=",
    });
  });

  it("并发提交时同步标记拒绝第二次调用", async () => {
    const evidencePath = join(env.root, "concurrent.json");
    await writeInputProbeExtension(
      join(env.agentDir, "extensions"),
      "input-probe",
      evidencePath,
      50,
    );

    const handle = await openSession();
    const first = handle.submit("第一条消息");

    await expect(handle.submit("第二条消息")).rejects.toThrow("会话已有提交正在处理");
    await expect(first).resolves.toBeUndefined();

    await expect(handle.submit("第三条消息")).resolves.toBeUndefined();
    expect((await readEvidence(evidencePath)).text).toBe("第三条消息");
  });

  it("isBusy 与 Pi 会话的空闲状态一致", async () => {
    const handle = await openSession();

    expect(handle.isBusy).toBe(false);
    expect(handle.isBusy).toBe(!handle.session.isIdle);
  });
});

describe("dispose 后拒绝公开操作", () => {
  it("所有公开操作抛出 RuntimeError", async () => {
    const handle = await openSession();
    handle.dispose();

    await expect(handle.submit("消息")).rejects.toBeInstanceOf(RuntimeError);
    await expect(handle.submit("消息")).rejects.toThrow("会话已释放");
    await expect(handle.steer("消息")).rejects.toThrow("会话已释放");
    await expect(handle.abort()).rejects.toThrow("会话已释放");
    await expect(handle.compact()).rejects.toThrow("会话已释放");
    await expect(handle.setModel("anthropic", "claude-sonnet-4-5")).rejects.toThrow("会话已释放");
    expect(() => handle.setThinkingLevel("high")).toThrow("会话已释放");
    expect(() => handle.subscribe(() => {})).toThrow("会话已释放");
  });

  it("重复 dispose 保持安静", async () => {
    const handle = await openSession();

    handle.dispose();
    expect(() => handle.dispose()).not.toThrow();
    expect(handle.subscriberCount).toBe(0);
    expect(handle.isSubscribed).toBe(false);
  });
});
