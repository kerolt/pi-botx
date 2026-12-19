import { mkdir, mkdtemp, readdir, readFile, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { feishuOnboarding } from "../../src/channel/feishu/onboarding.ts";
import { controlRequest } from "../../src/cli/client.ts";
import type { CliIo } from "../../src/cli/io.ts";
import { runCli } from "../../src/cli/main.ts";
import {
  findBoundBotId,
  readCredentialsOrEmpty,
  rebindOnboardedBot,
} from "../../src/cli/management.ts";
import { startAgentRuntime } from "../../src/cli/setup.ts";
import { writeCredentialsFile } from "../../src/core/config/credentials.ts";
import { type PiImPaths, resolvePiImPaths } from "../../src/core/config/paths.ts";
import { readPiImConfigOrDefault, writePiImConfigAtomic } from "../../src/core/config/store.ts";
import type { ChannelOnboardingResult } from "../../src/core/contracts/channel.ts";
import { parseBot } from "../../src/core/domain/bot.ts";

let root: string;
let paths: PiImPaths;

interface CliRun {
  code: number;
  stdout: string;
  stderr: string;
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "pi-im-manage-"));
  paths = resolvePiImPaths({ PI_CODING_AGENT_DIR: join(root, "agent") });
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

async function cli(...args: string[]): Promise<CliRun> {
  const out: string[] = [];
  const err: string[] = [];
  const io: CliIo = {
    stdout: (text) => out.push(text),
    stderr: (text) => err.push(text),
  };

  const code = await runCli(["node", "pi-botx", "--agent-dir", paths.agentDir, ...args], io);

  return { code, stdout: out.join("\n"), stderr: err.join("\n") };
}

async function writePersonaFile(id: string, systemPrompt: string): Promise<string> {
  const filePath = join(root, `${id}-input.md`);

  await writeFile(
    filePath,
    ["---", `id: ${id}`, `name: ${id} 名称`, "description: 测试人格", "---", "", systemPrompt].join(
      "\n",
    ),
    "utf8",
  );

  return filePath;
}

const SCAN_APP_ID = "cli_test_app";

/** 构造一次扫码结果，凭据字段与 `seedBot` 写入的值一致。 */
function scanResult(overrides: Partial<ChannelOnboardingResult> = {}): ChannelOnboardingResult {
  return {
    credentials: { appId: SCAN_APP_ID, appSecret: "rotated-secret" },
    applicationId: SCAN_APP_ID,
    scanUserOpenId: "ou_scanner",
    tenantBrand: "feishu",
    suggestedBotId: "feishu-test-app",
    ...overrides,
  };
}

/** 按 agent 直接编辑文件的结果写入 Bot 定义与对应凭据。 */
async function seedBot(id: string, overrides: Record<string, unknown> = {}): Promise<void> {
  await mkdir(paths.dataDir, { recursive: true, mode: 0o700 });

  const config = await readPiImConfigOrDefault(paths.configPath);
  const bot = parseBot({
    id,
    name: `${id} 名称`,
    channel: "feishu",
    credentialRef: `${id}-cred`,
    personaId: "support-engineer",
    workspace: join(root, "workspace"),
    access: {
      admins: [],
      directUsers: [],
      groups: [],
      commands: { allow: [] },
      groupTrigger: { requireMention: true, respondToBots: false },
    },
    busyStrategy: "queue",
    enabled: true,
    ...overrides,
  });

  await writePiImConfigAtomic(paths.configPath, { ...config, bots: [...config.bots, bot] });
  await writeCredentialEntry(`${id}-cred`, "test-secret");
}

async function writeCredentialEntry(
  ref: string,
  secret: string,
  appId = SCAN_APP_ID,
): Promise<void> {
  await mkdir(paths.dataDir, { recursive: true, mode: 0o700 });

  const current = await readCredentialsOrEmpty(paths.credentialsPath);

  await writeCredentialsFile(paths.credentialsPath, {
    ...current,
    credentials: { ...current.credentials, [ref]: { appId, appSecret: secret } },
  });
}

describe("首次配置与人格管理", () => {
  it("空目录可以用命令创建人格", async () => {
    const personaFile = await writePersonaFile("support-engineer", "你是支持工程师。");

    const createdPersona = await cli("persona", "create", "--file", personaFile, "--json");
    expect(createdPersona.code).toBe(0);
    expect(JSON.parse(createdPersona.stdout)).toMatchObject({
      action: "persona_created",
      id: "support-engineer",
    });

    const personaStat = await stat(join(paths.personasDir, "support-engineer.md"));
    expect(personaStat.mode & 0o777).toBe(0o600);

    const bots = await cli("bot", "list", "--json");
    expect(JSON.parse(bots.stdout)).toEqual([]);
  });

  it("离线 list 与 show 读取持久配置", async () => {
    await cli("persona", "create", "--file", await writePersonaFile("support-engineer", "正文。"));
    await seedBot("support-bot");

    const bots = await cli("bot", "list", "--json");
    expect(bots.code).toBe(0);
    expect(JSON.parse(bots.stdout)).toMatchObject([
      { id: "support-bot", hasCredential: true, personaId: "support-engineer" },
    ]);

    const bot = await cli("bot", "show", "support-bot", "--json");
    expect(JSON.parse(bot.stdout)).toMatchObject({
      id: "support-bot",
      workspace: expect.any(String),
    });

    const personas = await cli("persona", "list", "--json");
    expect(JSON.parse(personas.stdout)).toEqual([
      { id: "support-engineer", name: "support-engineer 名称", description: "测试人格" },
    ]);

    const persona = await cli("persona", "show", "support-engineer", "--json");
    expect(JSON.parse(persona.stdout)).toMatchObject({ systemPrompt: "正文。" });
  });

  it("更新人格保持 Frontmatter 与正文", async () => {
    await cli(
      "persona",
      "create",
      "--file",
      await writePersonaFile("support-engineer", "旧正文。"),
    );

    const updatedFile = await writePersonaFile("support-engineer", "新正文。");
    const updated = await cli("persona", "update", "support-engineer", "--file", updatedFile);
    expect(updated.code).toBe(0);

    const persona = await cli("persona", "show", "support-engineer", "--json");
    expect(JSON.parse(persona.stdout)).toMatchObject({ systemPrompt: "新正文。" });

    const mismatched = await writePersonaFile("other-persona", "正文。");
    const rejected = await cli("persona", "update", "support-engineer", "--file", mismatched);
    expect(rejected.code).toBe(1);
    expect(rejected.stderr).toContain("与目标 support-engineer 不一致");
  });
});

describe("错误与约束", () => {
  it("拒绝包含目录分隔符的人格 ID", async () => {
    const result = await cli("persona", "remove", "invalid/id");

    expect(result.code).toBe(1);
    expect(result.stderr).toContain("PersonaPreset ID 校验失败");
  });

  it("拒绝声明 JavaScript 引擎的人格文件", async () => {
    const filePath = join(root, "javascript.md");
    await writeFile(filePath, '---javascript\n({ id: "persona", name: "人格" })\n---\n正文。');

    const result = await cli("persona", "create", "--file", filePath);

    expect(result.code).toBe(1);
    expect(result.stderr).toContain("Frontmatter 解析失败");
  });
  it("拒绝重复的人格", async () => {
    const personaFile = await writePersonaFile("support-engineer", "正文。");
    await cli("persona", "create", "--file", personaFile);

    const duplicatePersona = await cli("persona", "create", "--file", personaFile);
    expect(duplicatePersona.code).toBe(1);
    expect(duplicatePersona.stderr).toContain("人格已存在");
  });

  it("拒绝移除不存在的对象", async () => {
    const missingBot = await cli("bot", "remove", "missing-bot");
    expect(missingBot.code).toBe(1);
    expect(missingBot.stderr).toContain("Bot 不存在");

    const missingPersona = await cli("persona", "remove", "missing-persona");
    expect(missingPersona.code).toBe(1);
    expect(missingPersona.stderr).toContain("人格不存在");
  });

  it("拒绝删除仍被 Bot 引用的人格", async () => {
    await cli("persona", "create", "--file", await writePersonaFile("support-engineer", "正文。"));
    await seedBot("support-bot");

    const rejected = await cli("persona", "remove", "support-engineer");
    expect(rejected.code).toBe(1);
    expect(rejected.stderr).toContain("仍被 Bot 引用：support-bot");

    await cli("bot", "remove", "support-bot");

    const removed = await cli("persona", "remove", "support-engineer", "--json");
    expect(removed.code).toBe(0);
    expect(JSON.parse(removed.stdout)).toMatchObject({ action: "persona_removed" });
  });

  it("移除 Bot 保留已存凭据", async () => {
    await cli("persona", "create", "--file", await writePersonaFile("support-engineer", "正文。"));
    await seedBot("support-bot");

    await cli("bot", "remove", "support-bot");

    const credentials = JSON.parse(await readFile(paths.credentialsPath, "utf8")) as {
      credentials: Record<string, unknown>;
    };
    expect(Object.keys(credentials.credentials)).toEqual(["support-bot-cred"]);
    expect((await stat(paths.credentialsPath)).mode & 0o777).toBe(0o600);
  });

  it("写入不留下临时文件", async () => {
    await cli("persona", "create", "--file", await writePersonaFile("support-engineer", "正文。"));
    await seedBot("support-bot");

    const imEntries = await readdir(paths.dataDir);
    const personaEntries = await readdir(paths.personasDir);

    expect(imEntries.filter((name) => name.endsWith(".tmp"))).toEqual([]);
    expect(personaEntries.filter((name) => name.endsWith(".tmp"))).toEqual([]);
    expect(imEntries).toContain("config.json");
    expect(imEntries).not.toContain(".config.lock");
  });

  it("重绑失败时不覆盖已有配置", async () => {
    await cli("persona", "create", "--file", await writePersonaFile("support-engineer", "正文。"));
    await seedBot("support-bot");

    const before = await readFile(paths.configPath, "utf8");

    await expect(
      rebindOnboardedBot(paths, {
        id: "support-bot",
        onboarding: feishuOnboarding,
        registration: scanResult({
          applicationId: "cli_other_app",
          credentials: { appId: "cli_other_app", appSecret: "other-secret" },
        }),
      }),
    ).rejects.toThrow("凭据与本次扫码的应用不一致");

    expect(await readFile(paths.configPath, "utf8")).toBe(before);

    const bots = await cli("bot", "list", "--json");
    expect(JSON.parse(bots.stdout)).toHaveLength(1);
  });

  it("回收异常退出后留下的过期配置锁", async () => {
    const lockPath = join(paths.dataDir, ".config.lock");
    await mkdir(lockPath, { recursive: true });
    const expired = new Date(Date.now() - 120_000);
    await utimes(lockPath, expired, expired);

    const persona = await writePersonaFile("support-engineer", "正文。");
    const result = await cli("persona", "create", "--file", persona);

    expect(result.code).toBe(0);
    expect(await readdir(paths.dataDir)).not.toContain(".config.lock");
  });

  it("并发修改同一配置时串行化且不丢数据", async () => {
    const first = await writePersonaFile("support-engineer", "正文。");
    const second = await writePersonaFile("review-engineer", "正文。");

    const results = await Promise.all([
      cli("persona", "create", "--file", first),
      cli("persona", "create", "--file", second),
    ]);

    expect(results.map((result) => result.code)).toEqual([0, 0]);

    const personas = await cli("persona", "list", "--json");

    expect(
      (JSON.parse(personas.stdout) as Array<{ id: string }>).map((persona) => persona.id).sort(),
    ).toEqual(["review-engineer", "support-engineer"]);
  });
});

describe("扫码入口与重绑", () => {
  it("bot add 不再接受 --file 与 --credentials", async () => {
    const withFile = await cli("bot", "add", "--file", join(root, "bot.json"));
    expect(withFile.code).toBe(1);
    expect(withFile.stderr).toContain("unknown option '--file'");

    const withCredentials = await cli("bot", "add", "--credentials", join(root, "cred.json"));
    expect(withCredentials.code).toBe(1);
    expect(withCredentials.stderr).toContain("unknown option '--credentials'");
  });

  it("bot update 命令已移除", async () => {
    const result = await cli("bot", "update", "support-bot");

    expect(result.code).toBe(1);
    expect(result.stderr).toContain("unknown command 'update'");
  });

  it("按凭据里的应用标识识别已绑定的 Bot", async () => {
    await seedBot("support-bot");
    await seedBot("review-bot");
    await writeCredentialEntry("review-bot-cred", "other-secret", "cli_other_app");

    expect(await findBoundBotId(paths, feishuOnboarding, SCAN_APP_ID)).toBe("support-bot");
    expect(await findBoundBotId(paths, feishuOnboarding, "cli_other_app")).toBe("review-bot");
    expect(await findBoundBotId(paths, feishuOnboarding, "cli_unknown_app")).toBeUndefined();
  });

  it("重绑把新凭据写到已有引用并把扫码人补进白名单", async () => {
    await cli("persona", "create", "--file", await writePersonaFile("support-engineer", "正文。"));
    await seedBot("support-bot");

    const result = await rebindOnboardedBot(paths, {
      id: "support-bot",
      onboarding: feishuOnboarding,
      registration: scanResult(),
    });

    expect(result).toMatchObject({ action: "bot_rebound", id: "support-bot" });

    const credentials = await readCredentialsOrEmpty(paths.credentialsPath);
    expect(credentials.credentials["support-bot-cred"]).toEqual({
      appId: SCAN_APP_ID,
      appSecret: "rotated-secret",
    });

    const config = await readPiImConfigOrDefault(paths.configPath);
    expect(config.bots[0]?.access.admins).toEqual(["ou_scanner"]);
    expect(config.bots[0]?.access.directUsers).toEqual(["ou_scanner"]);
    expect((await stat(paths.credentialsPath)).mode & 0o777).toBe(0o600);
  });

  it("重绑保留已有的白名单成员", async () => {
    await seedBot("support-bot", {
      access: {
        admins: ["ou_admin"],
        directUsers: ["ou_user"],
        groups: [],
        commands: { allow: [] },
        groupTrigger: { requireMention: true, respondToBots: false },
      },
    });

    await rebindOnboardedBot(paths, {
      id: "support-bot",
      onboarding: feishuOnboarding,
      registration: scanResult({ scanUserOpenId: "ou_admin" }),
    });

    const config = await readPiImConfigOrDefault(paths.configPath);
    expect(config.bots[0]?.access.admins).toEqual(["ou_admin"]);
    expect(config.bots[0]?.access.directUsers).toEqual(["ou_user", "ou_admin"]);
  });

  it("重绑拒绝不存在的 Bot", async () => {
    await expect(
      rebindOnboardedBot(paths, {
        id: "missing-bot",
        onboarding: feishuOnboarding,
        registration: scanResult(),
      }),
    ).rejects.toThrow("Bot 不存在：missing-bot");
  });
});

describe("全局 --data-dir", () => {
  it("把配置与人格写入自定义数据目录", async () => {
    const dataDir = join(root, "custom-data");
    const out: string[] = [];
    const err: string[] = [];
    const io: CliIo = {
      stdout: (text) => out.push(text),
      stderr: (text) => err.push(text),
    };

    const code = await runCli(
      [
        "node",
        "pi-botx",
        "--agent-dir",
        paths.agentDir,
        "--data-dir",
        dataDir,
        "persona",
        "create",
        "--file",
        await writePersonaFile("support-engineer", "正文。"),
      ],
      io,
    );

    expect(err.join("\n")).toBe("");
    expect(code).toBe(0);
    expect(await readdir(join(dataDir, "personas"))).toEqual(["support-engineer.md"]);
    await expect(readdir(join(paths.agentDir, "im", "personas"))).rejects.toThrow();
  });
});

describe("加载时机", () => {
  it("持久配置由下一次启动加载", async () => {
    await cli("persona", "create", "--file", await writePersonaFile("support-engineer", "正文。"));
    await seedBot("support-bot");

    const runtime = await startAgentRuntime({ agentDir: paths.agentDir });

    try {
      const bots = await controlRequest<Array<{ id: string; personaId: string }>>(
        runtime.socketPath,
        "/v1/bots",
      );

      expect(bots).toMatchObject([{ id: "support-bot", personaId: "support-engineer" }]);
    } finally {
      await runtime.stop();
    }
  });
});
