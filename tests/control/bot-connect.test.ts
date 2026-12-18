import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createFeishuChannelFactory } from "../../src/channel/feishu/factory.ts";
import { CliError, controlRequest } from "../../src/cli/client.ts";
import {
  botConnectCommand,
  botDisconnectCommand,
  botTestCommand,
} from "../../src/cli/commands/bot.ts";
import type { CliIo } from "../../src/cli/io.ts";
import { runCli } from "../../src/cli/main.ts";
import type { AgentRuntime } from "../../src/cli/setup.ts";
import { startAgentRuntime } from "../../src/cli/setup.ts";
import type { ChannelRuntimeStatus } from "../../src/core/channel/manager.ts";
import { type PiImConfig, parsePiImConfig } from "../../src/core/config/schema.ts";
import type { ChannelProbeResult } from "../../src/core/contracts/channel.ts";
import type { ChannelAdapterFactory } from "../../src/core/contracts/index.ts";
import { type CliFixture, createCliFixture } from "../cli/fixtures.ts";

const appId = process.env.PI_IM_FEISHU_APP_ID;
const appSecret = process.env.PI_IM_FEISHU_APP_SECRET;
const hasCredentials = appId !== undefined && appSecret !== undefined;

let fixture: CliFixture;
let runtime: AgentRuntime | undefined;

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

async function readConfig(): Promise<PiImConfig> {
  return parsePiImConfig(JSON.parse(await readFile(fixture.paths.configPath, "utf8")));
}

/** 用真实飞书工厂启动运行时；给出 false 时不注册任何渠道工厂。 */
async function start(withFactory = true): Promise<void> {
  const registry = new Map<string, ChannelAdapterFactory>();

  if (withFactory) {
    registry.set("feishu", createFeishuChannelFactory({ mediaDir: join(fixture.root, "media") }));
  }

  runtime = await startAgentRuntime({
    agentDir: fixture.agentDir,
    channelRegistry: () => registry,
  });
}

function socketPath(): string {
  if (runtime === undefined) {
    throw new Error("运行时未启动");
  }

  return runtime.socketPath;
}

function post<T>(path: string): Promise<T> {
  return controlRequest<T>(socketPath(), path, { method: "POST", body: {} });
}

describe("控制接口 Bot 连接错误分类", () => {
  it("Bot 不存在返回 404", async () => {
    await start(false);

    await expect(post("/v1/bots/missing-bot/connect")).rejects.toMatchObject({ status: 404 });
    await expect(post("/v1/bots/missing-bot/test")).rejects.toMatchObject({ status: 404 });
  });

  it("未注册渠道工厂返回 409", async () => {
    await start(false);

    await expect(post("/v1/bots/support-bot/connect")).rejects.toMatchObject({ status: 409 });
    await expect(post("/v1/bots/support-bot/test")).rejects.toMatchObject({ status: 409 });
  });

  it("Bot 停用返回 409", async () => {
    const config = await readConfig();
    await writeFile(
      fixture.paths.configPath,
      `${JSON.stringify(
        { ...config, bots: config.bots.map((bot) => ({ ...bot, enabled: false })) },
        null,
        2,
      )}\n`,
      "utf8",
    );
    await start(false);

    await expect(post("/v1/bots/support-bot/connect")).rejects.toMatchObject({ status: 409 });
    await expect(post("/v1/bots/support-bot/disconnect")).rejects.toMatchObject({
      status: 409,
    });
  });

  it("未连接时 disconnect 幂等返回未连接状态", async () => {
    await start(false);

    const status = await post<ChannelRuntimeStatus>("/v1/bots/support-bot/disconnect");

    expect(status).toMatchObject({ botId: "support-bot", state: "disconnected" });
  });
});

describe("CLI Bot 连接错误路径", () => {
  it("控制服务未运行时直接报错", async () => {
    const { io } = captureIo();

    await expect(
      botConnectCommand({
        id: "support-bot",
        socketPath: `${fixture.paths.dataDir}/missing.sock`,
        json: false,
        io,
      }),
    ).rejects.toBeInstanceOf(CliError);
  });

  it("bot test 对不存在的 Bot 返回非零退出码与原因", async () => {
    await start(false);
    const stderr: string[] = [];
    const previous = process.env.PI_CODING_AGENT_DIR;
    process.env.PI_CODING_AGENT_DIR = fixture.agentDir;

    let code: number;

    try {
      code = await runCli(["node", "pi-im", "bot", "test", "missing-bot", "--json"], {
        stdout: () => {},
        stderr: (text) => {
          stderr.push(text);
        },
      });
    } finally {
      if (previous === undefined) {
        delete process.env.PI_CODING_AGENT_DIR;
      } else {
        process.env.PI_CODING_AGENT_DIR = previous;
      }
    }

    expect(code).toBe(1);
    expect(stderr.join("\n")).toContain("Bot 不存在");
  });
});

describe.skipIf(!hasCredentials)("真实飞书连接与控制接口", () => {
  beforeEach(async () => {
    await writeFile(
      fixture.paths.credentialsPath,
      `${JSON.stringify(
        {
          schemaVersion: 1,
          credentials: {
            "feishu-support": { appId: appId ?? "", appSecret: appSecret ?? "" },
          },
        },
        null,
        2,
      )}\n`,
      "utf8",
    );
    await start();
  });

  it("connect 后 status 反映渠道，disconnect 后消失", async () => {
    const connected = await post<ChannelRuntimeStatus>("/v1/bots/support-bot/connect");

    expect(connected).toMatchObject({ botId: "support-bot", state: "connected" });

    const status = await controlRequest<{ channels: ChannelRuntimeStatus[] }>(
      socketPath(),
      "/v1/status",
    );
    expect(status.channels).toEqual([
      expect.objectContaining({ botId: "support-bot", state: "connected" }),
    ]);

    const again = await post<ChannelRuntimeStatus>("/v1/bots/support-bot/connect");
    expect(again.state).toBe("connected");

    const disconnected = await post<ChannelRuntimeStatus>("/v1/bots/support-bot/disconnect");
    expect(disconnected.state).toBe("disconnected");

    const after = await controlRequest<{ channels: ChannelRuntimeStatus[] }>(
      socketPath(),
      "/v1/status",
    );
    expect(after.channels).toEqual([]);
  }, 60_000);

  it("CLI 输出连接状态与自检结果", async () => {
    const { io, stdout } = captureIo();

    await botConnectCommand({
      id: "support-bot",
      socketPath: socketPath(),
      json: true,
      io,
    });
    expect(JSON.parse(stdout.join("\n"))).toMatchObject({
      botId: "support-bot",
      state: "connected",
    });

    stdout.length = 0;
    await botTestCommand({ id: "support-bot", socketPath: socketPath(), json: true, io });
    expect(JSON.parse(stdout.join("\n"))).toMatchObject({ ok: true });

    stdout.length = 0;
    await botDisconnectCommand({
      id: "support-bot",
      socketPath: socketPath(),
      json: true,
      io,
    });
    expect(JSON.parse(stdout.join("\n"))).toMatchObject({ state: "disconnected" });
  }, 60_000);

  it("probe 返回机器人标识", async () => {
    const result = await post<ChannelProbeResult>("/v1/bots/support-bot/test");

    expect(result.ok).toBe(true);
    expect(result.detail).toContain("机器人");
  }, 60_000);
});
