import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CliError, controlRequest } from "../../src/cli/client.ts";
import type { AgentRuntime } from "../../src/cli/setup.ts";
import { startAgentRuntime } from "../../src/cli/setup.ts";
import { readCredentialsFile, writeCredentialsFile } from "../../src/core/config/credentials.ts";
import {
  readPiImConfigOrDefault,
  withDataDirLock,
  writePiImConfigAtomic,
} from "../../src/core/config/store.ts";
import type { BotSummary, ReloadResult, StatusResponse } from "../../src/core/control/types.ts";
import { parseBot } from "../../src/core/domain/bot.ts";
import type { PersonaPreset } from "../../src/core/domain/persona.ts";
import { writePersonaFile } from "../../src/core/persona/store.ts";
import { type CliFixture, createCliFixture } from "../cli/fixtures.ts";

let fixture: CliFixture;
let runtime: AgentRuntime;

const NEW_PERSONA: PersonaPreset = {
  id: "reload-persona",
  name: "重载人格",
  systemPrompt: "你是重载测试使用的人格。",
};

beforeEach(async () => {
  fixture = await createCliFixture();
  // 空渠道注册表：重载不连接真实平台，连接失败在结果里标记。
  runtime = await startAgentRuntime({
    agentDir: fixture.agentDir,
    channelRegistry: () => new Map(),
  });
});

afterEach(async () => {
  await runtime.stop();
  await fixture.cleanup();
});

/** 按真实写盘路径追加人格、凭据与 Bot 配置。 */
async function addBotOnDisk(): Promise<void> {
  await writePersonaFile(fixture.paths.personasDir, NEW_PERSONA);

  const bot = parseBot({
    id: "reload-bot",
    name: "重载机器人",
    channel: "feishu",
    credentialRef: "feishu-reload",
    personaId: NEW_PERSONA.id,
    workspace: fixture.workspace,
    access: {
      admins: ["ou_admin"],
      directUsers: [],
      groups: [],
      commands: { allow: [] },
      groupTrigger: { requireMention: true, respondToBots: false },
    },
    busyStrategy: "queue",
    enabled: true,
  });

  await withDataDirLock(fixture.paths.dataDir, async () => {
    const config = await readPiImConfigOrDefault(fixture.paths.configPath);

    await writePiImConfigAtomic(fixture.paths.configPath, {
      ...config,
      bots: [...config.bots, bot],
    });
  });

  const credentials = await readCredentialsFile(fixture.paths.credentialsPath);

  await writeCredentialsFile(fixture.paths.credentialsPath, {
    ...credentials,
    credentials: {
      ...credentials.credentials,
      "feishu-reload": { appId: "reload_app", appSecret: "reload-secret" },
    },
  });
}

function reload(): Promise<ReloadResult> {
  return controlRequest<ReloadResult>(runtime.socketPath, "/v1/reload", { method: "POST" });
}

describe("POST /v1/reload", () => {
  it("只加入新增 Bot 与新人格，并给出连接结果", async () => {
    await addBotOnDisk();

    const result = await reload();

    expect(result.personas).toEqual([NEW_PERSONA.id]);
    expect(result.bots).toHaveLength(1);
    expect(result.bots[0]).toMatchObject({
      id: "reload-bot",
      channel: "feishu",
      state: "failed",
    });
    expect(result.bots[0]?.error).toContain("渠道未注册");
    expect(runtime.gateway.hasBot("reload-bot")).toBe(true);

    const bots = await controlRequest<BotSummary[]>(runtime.socketPath, "/v1/bots");

    expect(bots.map((bot) => bot.id)).toContain("reload-bot");
  });

  it("重复重载不会重复加入同一个 Bot", async () => {
    await addBotOnDisk();

    await reload();

    expect(await reload()).toEqual({ bots: [], personas: [] });
  });

  it("并发重载共用同一个进行中的操作", async () => {
    await addBotOnDisk();

    const [first, second] = await Promise.all([reload(), reload()]);

    expect(first.bots.map((bot) => bot.id)).toEqual(["reload-bot"]);
    expect(second).toEqual(first);
  });

  it("已有 Bot 的修改在重载后生效", async () => {
    await withDataDirLock(fixture.paths.dataDir, async () => {
      const config = await readPiImConfigOrDefault(fixture.paths.configPath);
      const renamed = config.bots.map((bot) => ({ ...bot, name: "改名后的机器人" }));

      await writePiImConfigAtomic(fixture.paths.configPath, { ...config, bots: renamed });
    });

    const result = await reload();

    expect(result.bots).toMatchObject([{ id: "support-bot", updated: true }]);

    const bots = await controlRequest<BotSummary[]>(runtime.socketPath, "/v1/bots");
    const support = bots.find((bot) => bot.id === "support-bot");

    expect(support?.name).toBe("改名后的机器人");
  });

  it("已有 Bot 的扩展清单在重载后保持启动时的值", async () => {
    await withDataDirLock(fixture.paths.dataDir, async () => {
      const config = await readPiImConfigOrDefault(fixture.paths.configPath);
      const updated = config.bots.map((bot) => ({
        ...bot,
        extensions: ["extensions/added-after-start.ts"],
      }));

      await writePiImConfigAtomic(fixture.paths.configPath, { ...config, bots: updated });
    });

    await reload();

    expect(runtime.gateway.getBot("support-bot")?.extensions).toBeUndefined();
  });

  it("凭据变化时重建连接，失败原因写入结果", async () => {
    const credentials = await readCredentialsFile(fixture.paths.credentialsPath);

    await writeCredentialsFile(fixture.paths.credentialsPath, {
      ...credentials,
      credentials: {
        ...credentials.credentials,
        "feishu-support": { appId: "test-app", appSecret: "rotated-secret" },
      },
    });

    const result = await reload();

    expect(result.bots).toMatchObject([{ id: "support-bot", state: "failed", updated: true }]);
    expect(result.bots[0]?.error).toContain("渠道未注册");
  });

  it("未变化的 Bot 不重复处理", async () => {
    await addBotOnDisk();
    await reload();

    expect(await reload()).toEqual({ bots: [], personas: [] });
  });

  it("拒绝请求体", async () => {
    await expect(
      controlRequest(runtime.socketPath, "/v1/reload", { method: "POST", body: {} }),
    ).rejects.toThrow(CliError);
  });

  it("重载同步刷新 runtime.lifecycle 开关配置", async () => {
    await withDataDirLock(fixture.paths.dataDir, async () => {
      const config = await readPiImConfigOrDefault(fixture.paths.configPath);

      await writePiImConfigAtomic(fixture.paths.configPath, {
        ...config,
        runtime: {
          ...config.runtime,
          lifecycle: { notifyOnExit: false, notifyOnStart: false, cooldownSeconds: 60 },
        },
      });
    });

    await reload();

    const status = await controlRequest<StatusResponse>(runtime.socketPath, "/v1/status");
    expect(status.lifecycle).toMatchObject({
      notifyOnExit: false,
      notifyOnStart: false,
      cooldownSeconds: 60,
    });
  });
});
