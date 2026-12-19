import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createFeishuToolkit } from "../../src/channel/feishu/tools/index.ts";
import { defaultChannelToolkits } from "../../src/cli/channels.ts";
import type { ChannelToolContext } from "../../src/core/contracts/index.ts";
import {
  chatKeyOfTargetKey,
  type DeliveryTarget,
  deliveryTargetKey,
} from "../../src/core/contracts/target.ts";
import { Gateway } from "../../src/core/gateway/gateway.ts";
import { readSessionMessages } from "../../src/core/runtime/history.ts";
import {
  createGatewayTestEnv,
  defaultPersona,
  disposeGatewayTestEnv,
  type GatewayTestEnv,
  REVIEW_BOT_ID,
  SUPPORT_BOT_ID,
} from "./harness.ts";

const TENANT = "tenant-100";
const GROUP_ID = "oc_group";

let env: GatewayTestEnv | undefined;
let tempRoot: string | undefined;
let gateway: Gateway | undefined;

beforeEach(async () => {
  env = await createGatewayTestEnv();
  tempRoot = await mkdtemp(join(tmpdir(), "pi-im-topic-tool-"));
  gateway = undefined;
});

afterEach(async () => {
  await gateway?.stop();
  gateway = undefined;

  if (env !== undefined) {
    await disposeGatewayTestEnv(env);
    env = undefined;
  }

  if (tempRoot !== undefined) {
    await rm(tempRoot, { recursive: true, force: true });
    tempRoot = undefined;
  }
});

function requireEnv(): GatewayTestEnv {
  if (env === undefined) {
    throw new Error("测试环境未创建");
  }

  return env;
}

function requireTempRoot(): string {
  if (tempRoot === undefined) {
    throw new Error("临时目录未创建");
  }

  return tempRoot;
}

function targetOf(options: {
  botId?: string;
  tenant?: string;
  chatId?: string;
  threadId?: string | undefined;
}): DeliveryTarget {
  return {
    botId: options.botId ?? SUPPORT_BOT_ID,
    channel: "feishu",
    tenantOrDomain: options.tenant ?? TENANT,
    chatId: options.chatId ?? GROUP_ID,
    ...(options.threadId === undefined ? {} : { threadId: options.threadId }),
  };
}

function addBinding(target: DeliveryTarget, sessionFile: string): string {
  const testEnv = requireEnv();
  const targetKey = deliveryTargetKey(target);

  testEnv.state.bindings.upsert({
    targetKey,
    botId: target.botId,
    channel: target.channel,
    tenantOrDomain: target.tenantOrDomain,
    chatId: target.chatId,
    ...(target.threadId === undefined ? {} : { threadId: target.threadId }),
    sessionFile,
    personaId: defaultPersona.id,
    personaSnapshot: defaultPersona.systemPrompt,
  });

  return targetKey;
}

function createSessionFile(build: (manager: SessionManager) => void): string {
  const testEnv = requireEnv();
  const manager = SessionManager.create(testEnv.workspace, join(requireTempRoot(), "sessions"));

  build(manager);

  const sessionFile = manager.getSessionFile();

  if (sessionFile === undefined) {
    throw new Error("会话文件缺失");
  }

  return sessionFile;
}

function appendUser(manager: SessionManager, text: string, timestamp: number): string {
  return manager.appendMessage({
    role: "user",
    content: [{ type: "text", text }],
    timestamp,
  });
}

function appendAssistant(manager: SessionManager, text: string, timestamp: number): void {
  manager.appendMessage({
    role: "assistant",
    content: [
      { type: "thinking", thinking: "思考内容不应出现" },
      { type: "text", text },
      { type: "toolCall", id: `call_${timestamp}`, name: "bash", arguments: {} },
    ],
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
    timestamp,
  });
}

function appendToolResult(manager: SessionManager, text: string, timestamp: number): void {
  manager.appendMessage({
    role: "toolResult",
    toolCallId: "call_tool",
    toolName: "bash",
    content: [{ type: "text", text }],
    isError: false,
    timestamp,
  });
}

function contextFor(targetKey: string): ChannelToolContext {
  const testEnv = requireEnv();
  const bot = testEnv.bots.find((item) => item.id === SUPPORT_BOT_ID);

  if (bot === undefined) {
    throw new Error("测试环境缺少 Bot");
  }

  return {
    bot,
    targetKey,
    chatKey: chatKeyOfTargetKey(targetKey),
    listChatBindings: () => testEnv.state.bindings.list(),
    readSessionMessages: (sessionFile) => readSessionMessages(sessionFile),
  };
}

async function callTopicHistory(
  context: ChannelToolContext,
  params: { query?: string; limit?: number } = {},
): Promise<string> {
  const tool = createFeishuToolkit()
    .createTools(context)
    .find((item) => item.name === "topic_history");

  if (tool === undefined) {
    throw new Error("缺少 topic_history 工具");
  }

  const result = await tool.execute(
    "call-topic",
    params as never,
    undefined,
    undefined,
    undefined as never,
  );
  const block = result.content[0];

  if (block === undefined || block.type !== "text") {
    throw new Error("工具未返回文本结果");
  }

  return block.text;
}

function timestampLines(text: string): string[] {
  return text.split("\n").filter((line) => line.startsWith("["));
}

describe("topic_history", () => {
  it("限定同 Bot 同群范围，排除当前话题并跳过非文本与摘要条目", async () => {
    const base = 1_800_000_000_000;
    const currentTarget = targetOf({ threadId: "omt_current" });
    const currentKey = addBinding(
      currentTarget,
      createSessionFile((manager) => {
        appendUser(manager, "当前话题的消息", base);
      }),
    );
    const otherKey = addBinding(
      targetOf({ threadId: "omt_other" }),
      createSessionFile((manager) => {
        appendUser(manager, "部署流程 第一条", base + 1);
        appendAssistant(manager, "部署流程 回答", base + 2);
        appendToolResult(manager, "工具结果不应出现", base + 3);
        manager.appendCompaction("压缩摘要不应出现", null, 100);
        manager.appendCustomMessageEntry("probe", "自定义摘要不应出现", true);
        appendUser(manager, "最后一条消息", base + 4);
      }),
    );
    addBinding(
      targetOf({ threadId: undefined }),
      createSessionFile((manager) => {
        appendUser(manager, "主聊天消息", base + 5);
      }),
    );
    addBinding(
      targetOf({ chatId: "oc_other_group", threadId: "omt_x" }),
      createSessionFile((manager) => {
        appendUser(manager, "其他群消息", base + 6);
      }),
    );
    addBinding(
      targetOf({ botId: REVIEW_BOT_ID, threadId: "omt_review" }),
      createSessionFile((manager) => {
        appendUser(manager, "其他 Bot 消息", base + 7);
      }),
    );
    addBinding(
      targetOf({ tenant: "tenant-other", threadId: "omt_tenant" }),
      createSessionFile((manager) => {
        appendUser(manager, "其他租户消息", base + 8);
      }),
    );

    const context = contextFor(currentKey);

    expect(context.listChatBindings().length).toBe(6);

    const output = await callTopicHistory(context);

    expect(output).toContain("omt_other");
    expect(output).toContain("主聊天");
    expect(output).toContain("部署流程 第一条");
    expect(output).toContain("部署流程 回答");
    expect(output).toContain("最后一条消息");
    expect(output).toContain("主聊天消息");
    expect(output).toContain("用户：");
    expect(output).toContain("助手：");

    expect(output).not.toContain("当前话题的消息");
    expect(output).not.toContain("其他群消息");
    expect(output).not.toContain("其他 Bot 消息");
    expect(output).not.toContain("其他租户消息");
    expect(output).not.toContain("思考内容不应出现");
    expect(output).not.toContain("工具结果不应出现");
    expect(output).not.toContain("压缩摘要不应出现");
    expect(output).not.toContain("自定义摘要不应出现");

    expect(output.indexOf("部署流程 第一条")).toBeLessThan(output.indexOf("部署流程 回答"));
    expect(output.indexOf("部署流程 回答")).toBeLessThan(output.indexOf("最后一条消息"));
    // 当前上下文应仍可解析其他话题的会话文件。
    expect(otherKey).not.toBe(currentKey);
  });

  it("query 大小写不敏感匹配，limit 限制返回条数", async () => {
    const base = 1_800_001_000_000;
    const currentTarget = targetOf({ threadId: "omt_current_query" });
    const currentKey = addBinding(
      currentTarget,
      createSessionFile(() => {}),
    );
    addBinding(
      targetOf({ threadId: "omt_query" }),
      createSessionFile((manager) => {
        appendUser(manager, "Alpha 部署", base + 1);
        appendAssistant(manager, "beta 部署", base + 2);
        appendUser(manager, "GAMMA 测试", base + 3);
        appendAssistant(manager, "alpha 最后", base + 4);
      }),
    );

    const context = contextFor(currentKey);
    const filtered = await callTopicHistory(context, { query: "ALPHA" });

    expect(filtered).toContain("Alpha 部署");
    expect(filtered).toContain("alpha 最后");
    expect(filtered).not.toContain("beta 部署");
    expect(filtered).not.toContain("GAMMA 测试");

    const limited = await callTopicHistory(context, { limit: 2 });
    const lines = timestampLines(limited);

    expect(lines).toHaveLength(2);
    expect(limited).toContain("GAMMA 测试");
    expect(limited).toContain("alpha 最后");
    expect(limited).not.toContain("Alpha 部署");
  });

  it("单条消息截断到 500 字符，总字符达到 8000 后停止并附说明", async () => {
    const base = 1_800_002_000_000;
    const currentTarget = targetOf({ threadId: "omt_current_cap" });
    const currentKey = addBinding(
      currentTarget,
      createSessionFile(() => {}),
    );
    addBinding(
      targetOf({ threadId: "omt_cap" }),
      createSessionFile((manager) => {
        appendUser(manager, "长".repeat(600), base + 1);

        for (let index = 0; index < 30; index += 1) {
          appendUser(manager, `第${index}条 ${"字".repeat(500)}`, base + 2 + index);
        }
      }),
    );

    const context = contextFor(currentKey);
    const output = await callTopicHistory(context, { query: "长", limit: 1 });

    expect(output).toContain("长".repeat(500));
    expect(output).not.toContain("长".repeat(501));

    const capped = await callTopicHistory(context, { limit: 30 });

    expect(capped).toContain("总字符上限 8000");
    expect(capped.length).toBeLessThanOrEqual(
      8000 + "已达到总字符上限 8000，停止返回后续消息。".length + 2,
    );
    expect(timestampLines(capped).length).toBeLessThan(30);
    expect(capped).not.toContain("第29条");
  });

  it("单个会话文件缺失时在话题组内提示并继续返回其他话题", async () => {
    const base = 1_800_003_000_000;
    const currentTarget = targetOf({ threadId: "omt_current_missing" });
    const currentKey = addBinding(
      currentTarget,
      createSessionFile(() => {}),
    );
    addBinding(targetOf({ threadId: "omt_missing" }), join(requireTempRoot(), "missing.jsonl"));
    addBinding(
      targetOf({ threadId: "omt_good" }),
      createSessionFile((manager) => {
        appendUser(manager, "正常话题的消息", base);
      }),
    );

    const output = await callTopicHistory(contextFor(currentKey));

    expect(output).toContain("【话题：omt_missing】");
    expect(output).toContain("读取失败");
    expect(output).toContain("【话题：omt_good】");
    expect(output).toContain("正常话题的消息");
  });

  it("网关按渠道注册表把 topic_history 注入会话工具", async () => {
    const testEnv = requireEnv();
    gateway = new Gateway({
      config: testEnv.config,
      state: testEnv.state,
      runtime: testEnv.runtime,
      personas: testEnv.personas,
      credentials: testEnv.credentials,
      paths: testEnv.paths,
      channelToolkits: defaultChannelToolkits(),
    });
    gateway.start();

    const message = {
      eventId: "evt_topic_tool_inject",
      target: targetOf({ chatId: "oc_direct" }),
      conversation: { type: "direct" as const },
      sender: { id: "ou_user", isBot: false },
      blocks: [{ kind: "text" as const, text: "你好" }],
      mentions: [],
      trigger: { kind: "direct" as const },
      receivedAt: "2026-12-03T08:30:00.000Z",
    };
    const accepted = gateway.accept(message);

    if (!accepted.accepted) {
      throw new Error("消息未被接受");
    }

    await gateway.drain();

    const handle = gateway.session(deliveryTargetKey(message.target));

    if (handle === undefined) {
      throw new Error("会话未加载");
    }

    expect(defaultChannelToolkits().has("feishu")).toBe(true);
    expect(handle.session.getActiveToolNames()).toContain("topic_history");
  });
});
