import { readFile, writeFile } from "node:fs/promises";
import { request } from "node:http";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CliError } from "../../src/cli/client.ts";
import { buildSendRequestBody, sendCommand } from "../../src/cli/commands/send.ts";
import type { CliIo } from "../../src/cli/io.ts";
import type { AgentRuntime } from "../../src/cli/setup.ts";
import { startAgentRuntime } from "../../src/cli/setup.ts";
import { type PiImConfig, parsePiImConfig } from "../../src/core/config/schema.ts";
import {
  assertOutboundSupported,
  type ChannelCapabilities,
} from "../../src/core/contracts/channel.ts";
import { ControlError } from "../../src/core/control/errors.ts";
import {
  assertAttachmentsReadable,
  buildSendMessage,
  type SendBody,
} from "../../src/core/control/send.ts";
import { resolveDeliveryTarget } from "../../src/core/control/target.ts";
import { type CliFixture, createCliFixture } from "../cli/fixtures.ts";

let fixture: CliFixture;
let runtime: AgentRuntime | undefined;

const BINDING_BASE = {
  targetKey: "support-botfeishutenant_aoc_chat",
  botId: "support-bot",
  channel: "feishu",
  tenantOrDomain: "tenant_a",
  chatId: "oc_chat",
  sessionFile: "/tmp/session.jsonl",
  personaId: "support-engineer",
  personaSnapshot: "你是支持工程师",
  createdAt: "2026-12-03T08:30:00.000Z",
  updatedAt: "2026-12-03T08:30:00.000Z",
};

const capabilities: ChannelCapabilities = {
  channel: "feishu",
  threads: true,
  streaming: true,
  markdown: true,
  cards: true,
  media: { image: true, file: true },
  interactions: [],
};

async function readConfig(): Promise<PiImConfig> {
  return parsePiImConfig(JSON.parse(await readFile(fixture.paths.configPath, "utf8")));
}

async function writeConfig(config: PiImConfig): Promise<void> {
  await writeFile(fixture.paths.configPath, `${JSON.stringify(config, null, 2)}\n`, "utf8");
}

beforeEach(async () => {
  fixture = await createCliFixture();
});

afterEach(async () => {
  await runtime?.stop();
  runtime = undefined;
  await fixture.cleanup();
});

function captureIo(): { io: CliIo; stdout: string[]; stderr: string[] } {
  const stdout: string[] = [];
  const stderr: string[] = [];

  return {
    io: {
      stdout: (text) => {
        stdout.push(text);
      },
      stderr: (text) => {
        stderr.push(text);
      },
    },
    stdout,
    stderr,
  };
}

function post(
  socketPath: string,
  path: string,
  body: unknown,
): Promise<{
  status: number;
  body: string;
}> {
  const payload = typeof body === "string" ? body : JSON.stringify(body);

  return new Promise((resolve, reject) => {
    const stream = request(
      {
        socketPath,
        path,
        method: "POST",
        headers: {
          "content-type": "application/json",
          "content-length": Buffer.byteLength(payload).toString(),
        },
      },
      (response) => {
        const chunks: Buffer[] = [];

        response.on("data", (chunk: Buffer) => chunks.push(chunk));
        response.on("end", () => {
          resolve({
            status: response.statusCode ?? 0,
            body: Buffer.concat(chunks).toString("utf8"),
          });
        });
      },
    );

    stream.on("error", reject);
    stream.write(payload);
    stream.end();
  });
}

describe("目标推导", () => {
  /** 用例按配置文件组织，解析器接收 Bot 列表。 */
  function resolveSendTarget(input: {
    config: PiImConfig;
    bindings: Parameters<typeof resolveDeliveryTarget>[0]["bindings"];
    request: Parameters<typeof resolveDeliveryTarget>[0]["request"];
  }) {
    return resolveDeliveryTarget({
      bots: input.config.bots,
      bindings: input.bindings,
      request: input.request,
    });
  }
  const config: PiImConfig = {
    schemaVersion: 1,
    runtime: { maxConcurrentTurns: 1 },
    bots: [
      {
        id: "support-bot",
        name: "支持机器人",
        channel: "feishu",
        credentialRef: "feishu-support",
        personaId: "support-engineer",
        workspace: "/tmp/workspace",
        access: {
          admins: [],
          directUsers: [],
          groups: [],
          commands: { allow: [] },
          groupTrigger: { requireMention: true, respondToBots: false },
        },
        busyStrategy: "queue",
        enabled: true,
      },
    ],
  };

  it("私聊绑定推导出 tenantOrDomain", () => {
    const target = resolveSendTarget({
      config,
      bindings: [BINDING_BASE],
      request: { botId: "support-bot", chatId: "oc_chat" },
    });

    expect(target).toEqual({
      botId: "support-bot",
      channel: "feishu",
      tenantOrDomain: "tenant_a",
      chatId: "oc_chat",
    });
  });

  it("话题绑定按 threadId 推导", () => {
    const target = resolveSendTarget({
      config,
      bindings: [
        BINDING_BASE,
        { ...BINDING_BASE, threadId: "omt_topic", tenantOrDomain: "tenant_topic" },
      ],
      request: { botId: "support-bot", chatId: "oc_chat", threadId: "omt_topic" },
    });

    expect(target.tenantOrDomain).toBe("tenant_topic");
    expect(target.threadId).toBe("omt_topic");
  });

  it("没有绑定时要求显式传入", () => {
    expect(() =>
      resolveSendTarget({
        config,
        bindings: [],
        request: { botId: "support-bot", chatId: "oc_missing" },
      }),
    ).toThrow(ControlError);

    expect(() =>
      resolveSendTarget({
        config,
        bindings: [],
        request: { botId: "support-bot", chatId: "oc_missing" },
      }),
    ).toThrow("请显式传入 tenantOrDomain");
  });

  it("多个不同取值时要求显式传入", () => {
    expect(() =>
      resolveSendTarget({
        config,
        bindings: [BINDING_BASE, { ...BINDING_BASE, tenantOrDomain: "tenant_b" }],
        request: { botId: "support-bot", chatId: "oc_chat" },
      }),
    ).toThrow("存在 2 个取值");
  });

  it("显式传入时直接使用，不读绑定", () => {
    const target = resolveSendTarget({
      config,
      bindings: [BINDING_BASE, { ...BINDING_BASE, tenantOrDomain: "tenant_b" }],
      request: { botId: "support-bot", chatId: "oc_chat", tenantOrDomain: "tenant_explicit" },
    });

    expect(target.tenantOrDomain).toBe("tenant_explicit");
  });

  it("绑定渠道与 Bot 渠道不一致时拒绝", () => {
    expect(() =>
      resolveSendTarget({
        config,
        bindings: [{ ...BINDING_BASE, channel: "slack" }],
        request: { botId: "support-bot", chatId: "oc_chat" },
      }),
    ).toThrow("与 Bot 渠道 feishu 不一致");
  });

  it("Bot 不存在时报 404", () => {
    try {
      resolveSendTarget({
        config,
        bindings: [],
        request: { botId: "missing-bot", chatId: "oc_chat" },
      });
      throw new Error("应当抛出错误");
    } catch (error) {
      expect(error).toBeInstanceOf(ControlError);
      expect((error as ControlError).status).toBe(404);
    }
  });
});

describe("消息构造", () => {
  const request: SendBody = {
    botId: "support-bot",
    chatId: "oc_chat",
    tenantOrDomain: "tenant_a",
    text: "**部署完成**",
    attachments: [
      { kind: "image", path: "/tmp/report.png" },
      { kind: "file", path: "/tmp/build.log" },
      { kind: "file", path: "/tmp/custom.log", name: "日志.log" },
    ],
  };

  it("按渠道能力选择文本格式并生成附件块", () => {
    const target = {
      botId: "support-bot",
      channel: "feishu",
      tenantOrDomain: "tenant_a",
      chatId: "oc_chat",
    };

    const message = buildSendMessage({ request, target, capabilities });

    expect(message.blocks).toEqual([
      { kind: "text", text: "**部署完成**", format: "markdown" },
      { kind: "image", source: { kind: "localPath", path: "/tmp/report.png" } },
      { kind: "file", source: { kind: "localPath", path: "/tmp/build.log" }, name: "build.log" },
      { kind: "file", source: { kind: "localPath", path: "/tmp/custom.log" }, name: "日志.log" },
    ]);

    const plain = buildSendMessage({
      request,
      target,
      capabilities: { ...capabilities, markdown: false },
    });
    expect(plain.blocks[0]).toEqual({ kind: "text", text: "**部署完成**", format: "plain" });
  });

  it("渠道能力不足时由能力校验拒绝", () => {
    const target = {
      botId: "support-bot",
      channel: "feishu",
      tenantOrDomain: "tenant_a",
      chatId: "oc_chat",
    };
    const message = buildSendMessage({
      request,
      target,
      capabilities: { ...capabilities, media: { image: false, file: false }, threads: false },
    });

    expect(() => assertOutboundSupported(message, capabilities)).not.toThrow();
    expect(() =>
      assertOutboundSupported(message, {
        ...capabilities,
        media: { image: false, file: false },
      }),
    ).toThrow("渠道不支持图片");
  });
});

describe("控制接口 /v1/send", () => {
  beforeEach(async () => {
    runtime = await startAgentRuntime({ agentDir: fixture.agentDir });
  });

  function socketPath(): string {
    if (runtime === undefined) {
      throw new Error("运行时未启动");
    }

    return runtime.socketPath;
  }

  it("Bot 不存在返回 404", async () => {
    const response = await post(socketPath(), "/v1/send", {
      botId: "missing-bot",
      chatId: "oc_chat",
      text: "你好",
    });

    expect(response.status).toBe(404);
  });

  it("渠道未连接返回 409", async () => {
    const response = await post(socketPath(), "/v1/send", {
      botId: "support-bot",
      chatId: "oc_chat",
      tenantOrDomain: "tenant_a",
      text: "你好",
    });

    expect(response.status).toBe(409);
    expect(JSON.parse(response.body).error).toContain("渠道未连接");
  });

  it("Bot 停用返回 409", async () => {
    const config = await readConfig();
    await writeConfig({
      ...config,
      bots: config.bots.map((bot) => ({ ...bot, enabled: false })),
    });
    await runtime?.stop();
    runtime = await startAgentRuntime({ agentDir: fixture.agentDir });

    const response = await post(socketPath(), "/v1/send", {
      botId: "support-bot",
      chatId: "oc_chat",
      tenantOrDomain: "tenant_a",
      text: "你好",
    });

    expect(response.status).toBe(409);
    expect(JSON.parse(response.body).error).toContain("已停用");
  });

  it("请求体校验失败全部返回 400", async () => {
    const cases: unknown[] = [
      { chatId: "oc_chat", text: "缺少 botId" },
      { botId: "support-bot", text: "缺少 chatId" },
      { botId: "support-bot", chatId: "oc_chat", text: "长".repeat(30001) },
      {
        botId: "support-bot",
        chatId: "oc_chat",
        text: "附件太多",
        attachments: Array.from({ length: 11 }, (_, index) => ({
          kind: "image",
          path: `/tmp/${index}.png`,
        })),
      },
      {
        botId: "support-bot",
        chatId: "oc_chat",
        attachments: [{ kind: "file", path: "relative.log" }],
      },
      { botId: "support-bot", chatId: "oc_chat" },
      { botId: "support-bot", chatId: "oc_chat", text: "你好", unexpected: true },
    ];

    for (const body of cases) {
      const response = await post(socketPath(), "/v1/send", body);

      expect(response.status).toBe(400);
    }
  });
});

describe("附件可读性", () => {
  it("不存在的附件返回 400 并附路径", async () => {
    const missing = join(fixture.root, "missing.png");

    await expect(assertAttachmentsReadable([{ kind: "image", path: missing }])).rejects.toThrow(
      missing,
    );

    expect(() => assertAttachmentsReadable([])).not.toThrow();
  });

  it("可读的临时文件通过校验", async () => {
    const path = join(fixture.root, "report.png");
    await writeFile(path, "fake-image", "utf8");

    await expect(assertAttachmentsReadable([{ kind: "image", path }])).resolves.toBeUndefined();
  });
});

describe("CLI send", () => {
  it("--text-file 读取真实文件并保留换行", async () => {
    const textPath = join(fixture.root, "message.txt");
    await writeFile(textPath, "第一行\n第二行\n", "utf8");
    const { io } = captureIo();

    const body = (await buildSendRequestBody({
      socketPath: join(fixture.root, "missing.sock"),
      bot: "support-bot",
      chat: "oc_chat",
      textFile: textPath,
      images: ["report.png"],
      files: ["build.log"],
      json: true,
      io,
    })) as { text?: string; attachments?: Array<{ path: string }> };

    expect(body.text).toBe("第一行\n第二行\n");
    expect(body.attachments?.map((attachment) => attachment.path)).toEqual([
      resolve("report.png"),
      resolve("build.log"),
    ]);
  });

  it("控制服务未运行时给出明确错误", async () => {
    const { io } = captureIo();

    await expect(
      sendCommand({
        socketPath: join(fixture.root, "missing.sock"),
        bot: "support-bot",
        chat: "oc_chat",
        text: "你好",
        images: [],
        files: [],
        json: false,
        io,
      }),
    ).rejects.toThrow("控制服务未运行");
  });

  it("--text 与 --text-file 同时给出时报错", async () => {
    const { io } = captureIo();

    await expect(
      sendCommand({
        socketPath: join(fixture.root, "missing.sock"),
        bot: "support-bot",
        chat: "oc_chat",
        text: "直接文本",
        textFile: "/tmp/any.txt",
        images: [],
        files: [],
        json: false,
        io,
      }),
    ).rejects.toBeInstanceOf(CliError);
  });

  it("缺少接收方与附件超限在本地报错", async () => {
    const { io } = captureIo();

    await expect(
      sendCommand({
        socketPath: join(fixture.root, "missing.sock"),
        bot: "support-bot",
        chat: "oc_chat",
        images: [],
        files: [],
        json: false,
        io,
      }),
    ).rejects.toThrow("必须提供 --text、--text-file 或至少一个附件");

    await expect(
      sendCommand({
        socketPath: join(fixture.root, "missing.sock"),
        bot: "support-bot",
        chat: "oc_chat",
        images: Array.from({ length: 11 }, (_, index) => `/tmp/${index}.png`),
        files: [],
        json: false,
        io,
      }),
    ).rejects.toThrow("附件最多 10 个");
  });
});
