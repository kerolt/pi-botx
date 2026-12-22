import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { RuntimeEvent } from "../../src/core/runtime/events.ts";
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

async function openSession(options: { cancelUi?: boolean } = {}): Promise<SessionHandle> {
  const handle = await runtime.openSession({
    bot: botFor(env.workspace),
    targetKey,
    persona,
    ...(options.cancelUi === undefined ? {} : { cancelUi: options.cancelUi }),
  });
  handles.push(handle);

  return handle;
}

function nextInteractionRequest(
  handle: SessionHandle,
): Promise<Extract<RuntimeEvent, { type: "interaction_request" }>> {
  return new Promise((resolve) => {
    const unsubscribe = handle.subscribe((event) => {
      if (event.type !== "interaction_request") {
        return;
      }

      unsubscribe();
      resolve(event);
    });
  });
}

async function callConfirm(
  handle: SessionHandle,
  params: { title: string; message: string },
  signal?: AbortSignal,
) {
  const definition = handle.session.getToolDefinition("pimo-confirm");

  if (definition === undefined) {
    throw new Error("pimo-confirm 工具未注册");
  }

  const context = handle.session.extensionRunner.createToolContext("call_confirm", signal);

  return await definition.execute("call_confirm", params, signal, undefined, context);
}

describe("内置 ask-user 扩展", () => {
  it("扩展清单只加载指定入口时 pimo-confirm 工具仍然可用", async () => {
    const filtered = await PiRuntime.create({
      agentDir: env.agentDir,
      sessionDir: env.sessionDir,
      extensions: ["extensions/missing.ts"],
    });
    runtime = filtered;
    const handle = await openSession();

    expect(handle.session.getActiveToolNames()).toContain("pimo-confirm");
    expect(
      handle.session.resourceLoader.getExtensions().extensions.map((extension) => extension.path),
    ).toContain("<inline:ask-user>");
    expect(handle.session.getAllTools().find((tool) => tool.name === "pimo-confirm")).toMatchObject(
      { name: "pimo-confirm", exposure: "model-only" },
    );
  });

  it("模型调用 pimo-confirm 时发起提问，批准后返回批准结果", async () => {
    const handle = await openSession();
    const requestEmitted = nextInteractionRequest(handle);
    const resultPending = callConfirm(handle, {
      title: "部署确认",
      message: "是否继续部署？",
    });
    const request = await requestEmitted;

    expect(request.prompt).toBe("部署确认\n\n是否继续部署？");
    expect(request.input).toEqual({ kind: "confirm" });
    expect(handle.pendingInteractions).toEqual([request.requestId]);

    handle.answerInteraction(request.requestId, { kind: "confirm", approved: true });

    await expect(resultPending).resolves.toEqual({
      content: [{ type: "text", text: "User approved the request." }],
      details: { approved: true },
    });
  });

  it("用户拒绝时 pimo-confirm 返回未批准结果", async () => {
    const handle = await openSession();
    const requestEmitted = nextInteractionRequest(handle);
    const resultPending = callConfirm(handle, {
      title: "删除确认",
      message: "是否删除该工作区？",
    });
    const request = await requestEmitted;

    handle.answerInteraction(request.requestId, { kind: "confirm", approved: false });

    await expect(resultPending).resolves.toEqual({
      content: [{ type: "text", text: "User did not approve the request." }],
      details: { approved: false },
    });
  });

  it("工具调用被取消时等待中的确认一并取消", async () => {
    const handle = await openSession();
    const controller = new AbortController();
    const requestEmitted = nextInteractionRequest(handle);
    const resultPending = callConfirm(
      handle,
      { title: "部署确认", message: "是否继续部署？" },
      controller.signal,
    );

    await requestEmitted;
    controller.abort();

    await expect(resultPending).resolves.toMatchObject({ details: { approved: false } });
    expect(handle.pendingInteractions).toEqual([]);
  });

  it("任务会话不发送提问，pimo-confirm 直接返回未批准结果", async () => {
    const handle = await openSession({ cancelUi: true });
    const events: RuntimeEvent[] = [];
    handle.subscribe((event) => events.push(event));

    await expect(
      callConfirm(handle, { title: "部署确认", message: "是否继续部署？" }),
    ).resolves.toMatchObject({ details: { approved: false } });
    expect(events.some((event) => event.type === "interaction_request")).toBe(false);
  });
});
