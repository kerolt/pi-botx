import { writeFile } from "node:fs/promises";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { writePiImConfigAtomic } from "../../src/core/config/store.ts";
import { deliveryTargetKey } from "../../src/core/contracts/target.ts";
import type { GatewayEvent } from "../../src/core/gateway/events.ts";
import type { Gateway } from "../../src/core/gateway/gateway.ts";
import type { SessionHandle } from "../../src/core/runtime/session-handle.ts";
import { inbound } from "./fixtures.ts";
import {
  createGateway,
  createGatewayTestEnv,
  disposeGatewayTestEnv,
  type GatewayTestEnv,
  readEvidence,
  replyTextOf,
} from "./harness.ts";

const TENANT = "tenant-100";

let env: GatewayTestEnv | undefined;
let gateway: Gateway | undefined;
let events: GatewayEvent[];

beforeEach(() => {
  events = [];
});

afterEach(async () => {
  await gateway?.stop();
  gateway = undefined;

  if (env !== undefined) {
    await disposeGatewayTestEnv(env);
    env = undefined;
  }
});

async function setup(): Promise<GatewayTestEnv> {
  env = await createGatewayTestEnv();
  const bot = env.bots[0];

  if (bot === undefined) {
    throw new Error("测试环境缺少 Bot");
  }

  const patched = {
    ...bot,
    access: { ...bot.access, commands: { allow: ["*"] } },
  };

  env.bots = [patched];
  env.config = { ...env.config, bots: [patched] };
  await writePiImConfigAtomic(env.paths.configPath, env.config);

  gateway = createGateway(env);
  gateway.subscribe((event) => events.push(event));
  gateway.start();

  return env;
}

function currentGateway(): Gateway {
  if (gateway === undefined) {
    throw new Error("网关未创建");
  }

  return gateway;
}

function command(text: string, eventId: string, chatId = "oc_direct"): string {
  const acceptance = currentGateway().accept(
    inbound({
      eventId,
      chatId,
      trigger: { kind: "command", command: text.split(/\s+/)[0] ?? text },
      blocks: [{ kind: "text", text }],
    }),
  );

  if (!acceptance.accepted) {
    throw new Error(`命令未被接受：${acceptance.detail}`);
  }

  return acceptance.turnId;
}

function turnText(turnId: string): string {
  return replyTextOf(events, turnId);
}

async function startChat(chatId: string, eventId: string): Promise<SessionHandle> {
  const acceptance = currentGateway().accept(
    inbound({ eventId, chatId, blocks: [{ kind: "text", text: "你好" }] }),
  );

  if (!acceptance.accepted) {
    throw new Error("消息未被接受");
  }

  await currentGateway().drain();

  const handle = currentGateway().session(deliveryTargetKey(inbound({ chatId }).target));

  if (handle === undefined) {
    throw new Error("会话未加载");
  }

  return handle;
}

function appendAssistant(handle: SessionHandle, text: string): void {
  handle.session.sessionManager.appendMessage({
    role: "assistant",
    content: [{ type: "text", text }],
    api: "openai-completions",
    provider: "test-provider",
    model: "test-model",
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "stop",
    timestamp: Date.now(),
  });
}

function appendToolResult(handle: SessionHandle, toolName: string, output: string): void {
  handle.session.sessionManager.appendMessage({
    role: "toolResult",
    toolCallId: `call_${toolName}`,
    toolName,
    content: [{ type: "text", text: output }],
    isError: false,
    timestamp: Date.now(),
  });
}

function messageLines(text: string): string[] {
  return text.split("\n").filter((line) => /^\*\*\d{2}:\d{2}\*\* (用户|助手|工具)：/.test(line));
}

describe("/history", () => {
  it("按旧到新展示最近消息，跳过非消息条目", async () => {
    const testEnv = await setup();
    const handle = await startChat("oc_direct", "evt_history_1");

    handle.session.sessionManager.appendMessage({
      role: "user",
      content: "第一条追问",
      timestamp: Date.now(),
    });
    appendAssistant(handle, "第一段回答");
    handle.session.sessionManager.appendThinkingLevelChange("high");
    handle.session.sessionManager.appendModelChange("test-provider", "test-model");
    appendToolResult(handle, "read", "不该显示的工具输出");

    const before = (await readEvidence(testEnv)).length;
    const turnId = command("/history", "evt_history_cmd");
    await currentGateway().drain();

    const text = turnText(turnId);
    const lines = messageLines(text);

    // 测试扩展直接接管输入，初始“你好”不会落进会话文件。
    expect(text).toContain("最近 3 条消息");
    expect(lines).toHaveLength(3);
    expect(lines[0]).toContain("用户：第一条追问");
    expect(lines[1]).toContain("助手：第一段回答");
    expect(lines[2]).toContain("工具：read");
    expect(text).not.toContain("不该显示的工具输出");
    expect((await readEvidence(testEnv)).length).toBe(before);
  });

  it("/history 3 只返回最近 3 条", async () => {
    await setup();
    const handle = await startChat("oc_direct", "evt_history_3");

    for (const text of ["一", "二", "三", "四"]) {
      handle.session.sessionManager.appendMessage({
        role: "user",
        content: text,
        timestamp: Date.now(),
      });
    }

    const turnId = command("/history 3", "evt_history_3_cmd");
    await currentGateway().drain();

    const lines = messageLines(turnText(turnId));

    expect(lines).toHaveLength(3);
    expect(lines[0]).toContain("用户：二");
    expect(lines[2]).toContain("用户：四");
  });

  it("非法参数只提示用法", async () => {
    await setup();
    await startChat("oc_direct", "evt_history_usage");

    for (const [index, argument] of ["0", "31", "abc"].entries()) {
      const turnId = command(`/history ${argument}`, `evt_history_usage_${index}`);
      await currentGateway().drain();

      const text = turnText(turnId);
      expect(text).toContain("用法：/history [1-30]");
      expect(messageLines(text)).toEqual([]);
    }
  });

  it("超长消息截断并标注，工具只显示名称", async () => {
    await setup();
    const handle = await startChat("oc_direct", "evt_history_truncate");

    handle.session.sessionManager.appendMessage({
      role: "user",
      content: "长".repeat(250),
      timestamp: Date.now(),
    });
    appendToolResult(handle, "bash", "机密结果");

    const turnId = command("/history", "evt_history_truncate_cmd");
    await currentGateway().drain();

    const text = turnText(turnId);
    expect(text).toContain("…（已截断）");
    expect(text).toContain(`用户：${"长".repeat(200)}…（已截断）`);
    expect(text).toContain("工具：bash");
    expect(text).not.toContain("机密结果");
  });

  it("没有会话时提示且不创建绑定", async () => {
    const testEnv = await setup();
    const before = testEnv.state.bindings.list().length;

    const turnId = command("/history", "evt_history_empty");
    await currentGateway().drain();

    expect(turnText(turnId)).toContain("当前没有已建立的会话");
    expect(testEnv.state.bindings.list()).toHaveLength(before);
  });

  it("会话文件损坏时回合失败并输出原因", async () => {
    const testEnv = await setup();
    const bot = testEnv.bots[0];
    const persona = bot === undefined ? undefined : testEnv.personas.get(bot.personaId);

    if (bot === undefined || persona === undefined) {
      throw new Error("测试配置缺少 Bot 或人格");
    }

    // 用真实运行时建一个未被任何聊天绑定的会话文件。
    const standalone = await testEnv.runtime.openSession({
      bot,
      targetKey: "manual-history",
      persona,
    });
    standalone.session.sessionManager.appendMessage({
      role: "user",
      content: "已有内容",
      timestamp: Date.now(),
    });
    const sessionFile = standalone.sessionFile;
    standalone.dispose();

    if (sessionFile === undefined) {
      throw new Error("会话文件缺失");
    }

    await currentGateway().bindSession({
      botId: "support-bot",
      chatId: "oc_bound",
      tenantOrDomain: TENANT,
      sessionFile,
    });

    await writeFile(sessionFile, "这不是 JSONL 会话文件\n", "utf8");

    const turnId = command("/history", "evt_history_corrupt_cmd", "oc_bound");
    await currentGateway().drain();

    const turn = testEnv.state.turns.find(turnId);
    expect(turn?.state).toBe("failed");
    expect(turn?.error).toBeDefined();
    expect(turn?.error).not.toBe("");
  });
});
