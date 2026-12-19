import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CliError, controlRequest } from "../../src/cli/client.ts";
import { sessionBindCommand, sessionUnbindCommand } from "../../src/cli/commands/session.ts";
import type { CliIo } from "../../src/cli/io.ts";
import type { AgentRuntime } from "../../src/cli/setup.ts";
import { startAgentRuntime } from "../../src/cli/setup.ts";
import { loadPiImConfig } from "../../src/core/config/loader.ts";
import { chatKeyOfTargetKey, deliveryTargetKey } from "../../src/core/contracts/target.ts";
import type { SessionBindingSummary } from "../../src/core/gateway/session-binding.ts";
import { loadPersonas } from "../../src/core/persona/loader.ts";
import { PiRuntime } from "../../src/core/runtime/runtime.ts";
import { type CliFixture, createCliFixture } from "../cli/fixtures.ts";
import { inbound } from "../gateway/fixtures.ts";

let fixture: CliFixture;
let runtime: AgentRuntime;
let runtimeSessions: PiRuntime;

const TENANT = "tenant-100";

beforeEach(async () => {
  fixture = await createCliFixture();
  runtime = await startAgentRuntime({ agentDir: fixture.agentDir });
  runtimeSessions = await PiRuntime.create({
    agentDir: fixture.agentDir,
    sessionDir: join(fixture.paths.dataDir, "sessions"),
  });
});

afterEach(async () => {
  await runtime.stop();
  await fixture.cleanup();
});

function captureIo(): { io: CliIo; stdout: string[] } {
  const stdout: string[] = [];

  return {
    io: {
      stdout: (text) => {
        stdout.push(text);
      },
      stderr: () => {},
    },
    stdout,
  };
}

function post<T>(path: string, body: unknown): Promise<T> {
  return controlRequest<T>(runtime.socketPath, path, { method: "POST", body });
}

async function newSessionFile(targetKey: string): Promise<string> {
  const config = await loadPiImConfig(fixture.paths.configPath);
  const personas = await loadPersonas(fixture.paths.personasDir);
  const bot = config.bots[0];
  const persona = personas.get("support-engineer");

  if (bot === undefined || persona === undefined) {
    throw new Error("测试配置缺少 Bot 或人格");
  }

  const handle = await runtimeSessions.openSession({ bot, targetKey, persona });

  // 会话文件在第一条消息持久化时才落盘。
  handle.session.sessionManager.appendMessage({
    role: "user",
    content: [{ type: "text", text: "已有会话内容" }],
    timestamp: Date.now(),
  });

  const sessionFile = handle.sessionFile;
  handle.dispose();

  if (sessionFile === undefined) {
    throw new Error("会话文件未创建");
  }

  return sessionFile;
}

function bind(
  chatId: string,
  sessionFile: string,
  threadId?: string,
): Promise<SessionBindingSummary> {
  return post("/v1/sessions/bind", {
    botId: "support-bot",
    chatId,
    tenantOrDomain: TENANT,
    ...(threadId === undefined ? {} : { threadId }),
    sessionFile,
  });
}

function targetKey(chatId: string): string {
  return deliveryTargetKey(inbound({ chatId }).target);
}

async function sendMessage(chatId: string, eventId: string): Promise<void> {
  const acceptance = runtime.gateway.accept(
    inbound({ eventId, chatId, blocks: [{ kind: "text", text: "继续" }] }),
  );

  if (!acceptance.accepted) {
    throw new Error(`消息未被接受：${acceptance.detail}`);
  }

  await runtime.gateway.drain();
}

describe("session bind", () => {
  it("绑定已有会话文件后，新聊天使用该文件", async () => {
    const sessionFile = await newSessionFile("manual-session");
    const summary = await bind("oc_bound", sessionFile);

    expect(summary).toMatchObject({
      botId: "support-bot",
      chatId: "oc_bound",
      sessionFile,
    });

    const binding = runtime.state.bindings.findByTargetKey(summary.targetKey);
    expect(binding?.sessionFile).toBe(sessionFile);

    await sendMessage("oc_bound", "evt_bind_1");

    expect(runtime.gateway.session(summary.targetKey)?.sessionFile).toBe(sessionFile);
  });

  it("绑定记录的人格快照等于 Bot 当前默认人格", async () => {
    const config = await loadPiImConfig(fixture.paths.configPath);
    const personas = await loadPersonas(fixture.paths.personasDir);
    const bot = config.bots[0];
    const persona = personas.get(bot?.personaId ?? "");

    if (bot === undefined || persona === undefined) {
      throw new Error("测试配置缺少 Bot 或人格");
    }

    const sessionFile = await newSessionFile("manual-persona");
    const summary = await bind("oc_persona", sessionFile);
    const binding = runtime.state.bindings.findByTargetKey(summary.targetKey);

    expect(binding?.personaId).toBe(bot.personaId);
    expect(binding?.personaSnapshot).toBe(persona.systemPrompt);
    expect(summary.personaId).toBe(bot.personaId);
  });

  it("同一文件的重复绑定是幂等的", async () => {
    const sessionFile = await newSessionFile("manual-idempotent");

    await bind("oc_same", sessionFile);
    const before = runtime.state.bindings.list().length;
    const again = await bind("oc_same", sessionFile);

    expect(again.sessionFile).toBe(sessionFile);
    expect(runtime.state.bindings.list()).toHaveLength(before);
  });

  it("目标已有其他文件时返回 409 且原绑定不变", async () => {
    const first = await newSessionFile("manual-first");
    const second = await newSessionFile("manual-second");

    await bind("oc_conflict", first);

    await expect(bind("oc_conflict", second)).rejects.toMatchObject({ status: 409 });
    expect(runtime.state.bindings.findByTargetKey(targetKey("oc_conflict"))?.sessionFile).toBe(
      first,
    );
  });

  it("会话文件已绑定其他聊天时返回 409", async () => {
    const sessionFile = await newSessionFile("manual-occupied");
    await bind("oc_owner", sessionFile);

    await expect(bind("oc_other", sessionFile)).rejects.toMatchObject({ status: 409 });
    expect(runtime.state.bindings.findByTargetKey(targetKey("oc_other"))).toBeUndefined();
  });

  it("无效的会话文件返回 400 并附路径", async () => {
    const missing = join(fixture.root, "missing.jsonl");
    const directory = join(fixture.root, "session-dir");
    const junk = join(fixture.root, "junk.jsonl");
    const notSession = join(fixture.root, "not-session.jsonl");

    await mkdir(directory, { recursive: true });
    await writeFile(junk, "这不是 JSON\n", "utf8");
    await writeFile(notSession, `${JSON.stringify({ type: "message" })}\n`, "utf8");

    for (const path of [missing, directory, junk, notSession]) {
      const error = await bind("oc_bad", path).catch((caught: unknown) => caught);

      expect(error).toMatchObject({ status: 400 });
      expect((error as Error).message).toContain(path);
    }
  });
});

describe("session unbind", () => {
  it("解绑后绑定删除并释放句柄，再次解绑返回 404", async () => {
    const sessionFile = await newSessionFile("manual-unbind");
    const summary = await bind("oc_unbind", sessionFile);
    await sendMessage("oc_unbind", "evt_unbind_1");

    expect(runtime.gateway.session(summary.targetKey)).toBeDefined();

    const removed = await post<SessionBindingSummary>("/v1/sessions/unbind", {
      botId: "support-bot",
      chatId: "oc_unbind",
      tenantOrDomain: TENANT,
    });

    expect(removed.sessionFile).toBe(sessionFile);
    expect(runtime.state.bindings.findByTargetKey(summary.targetKey)).toBeUndefined();
    expect(runtime.gateway.session(summary.targetKey)).toBeUndefined();

    await expect(
      post("/v1/sessions/unbind", {
        botId: "support-bot",
        chatId: "oc_unbind",
        tenantOrDomain: TENANT,
      }),
    ).rejects.toMatchObject({ status: 404 });
  });

  it("解绑保留聊天级工作区记录", async () => {
    const sessionFile = await newSessionFile("manual-unbind-workspace");
    const summary = await bind("oc_unbind_workspace", sessionFile);
    const override = join(fixture.root, "unbind-workspace");
    const chatKey = chatKeyOfTargetKey(summary.targetKey);

    await mkdir(override, { recursive: true });
    runtime.state.workspaces.upsert(chatKey, override);

    const removed = await post<SessionBindingSummary>("/v1/sessions/unbind", {
      botId: "support-bot",
      chatId: "oc_unbind_workspace",
      tenantOrDomain: TENANT,
    });

    expect(removed.workspace).toBe(override);
    expect(runtime.state.workspaces.findByChatKey(chatKey)?.workspace).toBe(override);
  });

  it("绑定摘要带上生效工作区与 Bot 默认值", async () => {
    const sessionFile = await newSessionFile("manual-bind-workspace");
    const summary = await bind("oc_bind_workspace", sessionFile);
    const config = await loadPiImConfig(fixture.paths.configPath);

    expect(summary.workspace).toBe(config.bots[0]?.workspace);
  });

  it("绑定变更不影响其他聊天的句柄与绑定", async () => {
    const first = await newSessionFile("manual-stable");
    const second = await newSessionFile("manual-new");
    const firstSummary = await bind("oc_stable", first);

    await sendMessage("oc_stable", "evt_stable_1");
    const handle = runtime.gateway.session(firstSummary.targetKey);
    expect(handle).toBeDefined();

    await bind("oc_new", second);

    expect(runtime.gateway.session(firstSummary.targetKey)).toBe(handle);
    expect(runtime.state.bindings.findByTargetKey(firstSummary.targetKey)?.sessionFile).toBe(first);
  });
});

describe("tenantOrDomain 推导", () => {
  it("唯一取值时无需显式传入", async () => {
    const sessionFile = await newSessionFile("manual-derive");
    const summary = await bind("oc_derive", sessionFile);

    const removed = await post<SessionBindingSummary>("/v1/sessions/unbind", {
      botId: "support-bot",
      chatId: "oc_derive",
    });

    expect(removed.targetKey).toBe(summary.targetKey);
  });

  it("没有绑定时返回 400", async () => {
    const sessionFile = await newSessionFile("manual-none");

    await expect(
      post("/v1/sessions/bind", {
        botId: "support-bot",
        chatId: "oc_no_binding",
        sessionFile,
      }),
    ).rejects.toMatchObject({ status: 400 });
  });

  it("多个取值时返回 400", async () => {
    const sessionFile = await newSessionFile("manual-multi");

    runtime.state.bindings.upsert({
      targetKey: targetKey("oc_multi"),
      botId: "support-bot",
      channel: "feishu",
      tenantOrDomain: "tenant_a",
      chatId: "oc_multi",
      sessionFile: "/tmp/a.jsonl",
      personaId: "support-engineer",
      personaSnapshot: "正文",
    });
    runtime.state.bindings.upsert({
      targetKey: `${targetKey("oc_multi")}topic`,
      botId: "support-bot",
      channel: "feishu",
      tenantOrDomain: "tenant_b",
      chatId: "oc_multi",
      threadId: "omt_topic",
      sessionFile: "/tmp/b.jsonl",
      personaId: "support-engineer",
      personaSnapshot: "正文",
    });

    await expect(
      post("/v1/sessions/bind", {
        botId: "support-bot",
        chatId: "oc_multi",
        sessionFile,
      }),
    ).rejects.toMatchObject({ status: 400 });
  });
});

describe("CLI session bind/unbind", () => {
  it("bind 输出 JSON 结果", async () => {
    const sessionFile = await newSessionFile("manual-cli");
    const { io, stdout } = captureIo();

    await sessionBindCommand({
      socketPath: runtime.socketPath,
      bot: "support-bot",
      chat: "oc_cli",
      tenant: TENANT,
      sessionFile,
      json: true,
      io,
    });

    const summary = JSON.parse(stdout.join("\n")) as SessionBindingSummary;
    expect(summary).toMatchObject({ chatId: "oc_cli", sessionFile });

    stdout.length = 0;
    await sessionUnbindCommand({
      socketPath: runtime.socketPath,
      bot: "support-bot",
      chat: "oc_cli",
      tenant: TENANT,
      json: true,
      io,
    });

    expect((JSON.parse(stdout.join("\n")) as SessionBindingSummary).targetKey).toBe(
      summary.targetKey,
    );
  });

  it("控制服务未运行时直接报错", async () => {
    const { io } = captureIo();

    await expect(
      sessionBindCommand({
        socketPath: join(fixture.root, "missing.sock"),
        bot: "support-bot",
        chat: "oc_cli",
        sessionFile: "/tmp/any.jsonl",
        json: false,
        io,
      }),
    ).rejects.toBeInstanceOf(CliError);
  });
});
