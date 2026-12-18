import { readFile } from "node:fs/promises";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { controlRequest } from "../../src/cli/client.ts";
import type { AgentRuntime } from "../../src/cli/setup.ts";
import { startAgentRuntime } from "../../src/cli/setup.ts";
import { type PiImConfig, parsePiImConfig } from "../../src/core/config/schema.ts";
import type { BotDetail } from "../../src/core/control/types.ts";
import { type CliFixture, createCliFixture } from "../cli/fixtures.ts";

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

async function readConfig(): Promise<PiImConfig> {
  return parsePiImConfig(JSON.parse(await readFile(fixture.paths.configPath, "utf8")));
}

async function start(): Promise<void> {
  runtime = await startAgentRuntime({
    agentDir: fixture.agentDir,
    channelRegistry: () => new Map(),
  });
}

function post<T>(path: string, body: unknown): Promise<T> {
  if (runtime === undefined) {
    throw new Error("运行时未启动");
  }

  return controlRequest<T>(runtime.socketPath, path, { method: "POST", body });
}

describe("控制接口切换流式", () => {
  it("写入配置并返回最新 Bot 详情", async () => {
    await start();

    const detail = await post<BotDetail>("/v1/bots/support-bot/streaming", { streaming: false });

    expect(detail.streaming).toBe(false);
    const config = await readConfig();
    expect(config.bots[0]?.streaming).toBe(false);

    await post<BotDetail>("/v1/bots/support-bot/streaming", { streaming: true });
    expect((await readConfig()).bots[0]?.streaming).toBe(true);
  });

  it("Bot 不存在返回 404", async () => {
    await start();

    await expect(
      post("/v1/bots/missing-bot/streaming", { streaming: false }),
    ).rejects.toMatchObject({ status: 404 });
  });

  it("请求体不是布尔值时返回 400", async () => {
    await start();

    await expect(
      post("/v1/bots/support-bot/streaming", { streaming: "off" }),
    ).rejects.toMatchObject({ status: 400 });
  });
});
