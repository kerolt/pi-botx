import { readFile, stat } from "node:fs/promises";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { writePiImConfigAtomic } from "../../src/core/config/store.ts";
import { deliveryTargetKey } from "../../src/core/contracts/target.ts";
import type { GatewayEvent } from "../../src/core/gateway/events.ts";
import type { Gateway } from "../../src/core/gateway/gateway.ts";
import { inbound } from "./fixtures.ts";
import {
  ADMIN_ID,
  createGateway,
  createGatewayTestEnv,
  defaultPersona,
  disposeGatewayTestEnv,
  type GatewayTestEnv,
  readEvidence,
  replyTextOf,
  USER_ID,
} from "./harness.ts";

const TEST_PROVIDER = "test-provider";

/**
 * 测试用的模型定义。模型 ID 从 PiRuntime 真实读取，
 * 不依赖任何真实供应商的模型名。
 */
const modelsJson = {
  providers: {
    [TEST_PROVIDER]: {
      baseUrl: "http://127.0.0.1:9/v1",
      api: "openai-completions",
      apiKey: "test-key",
      models: [{ id: "alpha-model" }, { id: "beta-model" }],
    },
  },
};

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

async function setup(allow: string[] = ["/status", "/model"]): Promise<GatewayTestEnv> {
  env = await createGatewayTestEnv({ modelsJson });
  const bot = env.bots[0];

  if (bot === undefined) {
    throw new Error("测试环境缺少 Bot");
  }

  const patched = {
    ...bot,
    access: {
      ...bot.access,
      commands: { allow },
    },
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

function command(
  text: string,
  eventId: string,
  senderId: string = ADMIN_ID,
): ReturnType<typeof inbound> {
  return inbound({
    eventId,
    senderId,
    trigger: { kind: "command", command: text.split(/\s+/)[0] ?? text },
    blocks: [{ kind: "text", text }],
  });
}

function turnText(turnId: string): string {
  return replyTextOf(events, turnId);
}

function providerModels(): string[] {
  if (env === undefined) {
    throw new Error("测试环境未创建");
  }

  return env.runtime.modelRuntime.getModels(TEST_PROVIDER).map((model) => model.id);
}

async function configText(): Promise<string> {
  if (env === undefined) {
    throw new Error("测试环境未创建");
  }

  return readFile(env.paths.configPath, "utf8");
}

interface ConfigShape {
  bots: Array<{ id: string; personaId: string; model?: { provider: string; id: string } }>;
}

async function readConfig(): Promise<ConfigShape> {
  return JSON.parse(await configText()) as ConfigShape;
}

function targetKey(chatId: string): string {
  return deliveryTargetKey(inbound({ chatId }).target);
}

async function startSession(chatId: string, eventId: string): Promise<void> {
  const accepted = currentGateway().accept(
    inbound({ eventId, chatId, blocks: [{ kind: "text", text: "你好" }] }),
  );

  if (!accepted.accepted) {
    throw new Error("消息未被接受");
  }

  await currentGateway().drain();
}

describe("/model 查看", () => {
  it("列出当前会话模型、Bot 默认模型与按 provider 分组的可用模型", async () => {
    const testEnv = await setup();
    await startSession("oc_first", "evt_model_first");

    const handle = currentGateway().session(targetKey("oc_first"));

    if (handle?.model === undefined) {
      throw new Error("会话未使用模型");
    }

    const before = (await readEvidence(testEnv)).length;
    const listed = currentGateway().accept(
      inbound({
        eventId: "evt_model_list",
        chatId: "oc_first",
        senderId: ADMIN_ID,
        trigger: { kind: "command", command: "/model" },
        blocks: [{ kind: "text", text: "/model" }],
      }),
    );
    expect(listed.accepted).toBe(true);
    await currentGateway().drain();

    if (!listed.accepted) {
      throw new Error("命令未被接受");
    }

    const text = turnText(listed.turnId);
    expect(text).toContain(`当前会话模型：${handle.model.provider}/${handle.model.id}`);
    expect(text).toContain("Bot 默认模型：Pi 默认");
    expect(text).toContain(`${TEST_PROVIDER}`);

    for (const id of providerModels()) {
      expect(text).toContain(id);
    }

    expect((await readEvidence(testEnv)).length).toBe(before);
  });
});

describe("/model 切换", () => {
  it("管理员切换后写入配置，新会话使用新模型，旧会话模型不变", async () => {
    const testEnv = await setup();
    await startSession("oc_first", "evt_model_session");
    const before = currentGateway().session(targetKey("oc_first"));
    const modelId = providerModels()[0];

    if (before?.model === undefined || modelId === undefined) {
      throw new Error("会话或测试模型缺失");
    }

    const oldModel = before.model;
    const switched = currentGateway().accept(
      command(`/model ${TEST_PROVIDER}/${modelId}`, "evt_model_switch"),
    );

    if (!switched.accepted) {
      throw new Error("命令未被接受");
    }

    await currentGateway().drain();

    expect(turnText(switched.turnId)).toContain(`已把默认模型切换为 ${TEST_PROVIDER}/${modelId}`);
    const config = await readConfig();
    expect(config.bots[0]?.model).toEqual({ provider: TEST_PROVIDER, id: modelId });
    expect(currentGateway().session(targetKey("oc_first"))?.model).toEqual(oldModel);
    expect(testEnv.state.bindings.findByTargetKey(targetKey("oc_first"))?.personaId).toBe(
      defaultPersona.id,
    );

    await startSession("oc_second", "evt_model_second");
    const created = currentGateway().session(targetKey("oc_second"));
    expect(created?.model).toEqual({ provider: TEST_PROVIDER, id: modelId });
  });

  it("非管理员切换被拒绝，配置未改写", async () => {
    await setup();
    const before = await configText();
    const modelId = providerModels()[0] ?? "";

    const refused = currentGateway().accept(
      command(`/model ${TEST_PROVIDER}/${modelId}`, "evt_model_user", USER_ID),
    );

    if (!refused.accepted) {
      throw new Error("命令未被接受");
    }

    await currentGateway().drain();

    expect(turnText(refused.turnId)).toContain("只有管理员可以切换模型");
    expect(await configText()).toBe(before);
  });

  it("不存在的模型给出提示，配置未改写", async () => {
    await setup();
    const before = await configText();

    const missing = currentGateway().accept(
      command(`/model ${TEST_PROVIDER}/missing-model`, "evt_model_missing"),
    );

    if (!missing.accepted) {
      throw new Error("命令未被接受");
    }

    await currentGateway().drain();

    const text = turnText(missing.turnId);
    expect(text).toContain("模型不可用");
    expect(text).toContain(`${TEST_PROVIDER}/missing-model`);
    expect(text).toContain(providerModels()[0] ?? "");
    expect(await configText()).toBe(before);

    const unknownProvider = currentGateway().accept(
      command("/model absent-provider/some-model", "evt_model_unknown_provider"),
    );

    if (!unknownProvider.accepted) {
      throw new Error("命令未被接受");
    }

    await currentGateway().drain();

    expect(turnText(unknownProvider.turnId)).toContain("可用 provider：");
    expect(await configText()).toBe(before);
  });

  it("格式错误只提示用法，配置未改写", async () => {
    await setup();
    const before = await configText();
    const modelId = providerModels()[0] ?? "";

    for (const [index, argument] of [
      "gpt5",
      `${TEST_PROVIDER}/a/b`,
      `Test-Provider/${modelId}`,
    ].entries()) {
      const invalid = currentGateway().accept(
        command(`/model ${argument}`, `evt_model_bad_${index}`),
      );

      if (!invalid.accepted) {
        throw new Error("命令未被接受");
      }

      await currentGateway().drain();

      expect(turnText(invalid.turnId)).toContain("用法：/model <provider>/<id>");
    }

    expect(await configText()).toBe(before);
  });

  it("/model default 清除默认模型，再次执行提示无需切换", async () => {
    const testEnv = await setup();
    const modelId = providerModels()[0];

    if (modelId === undefined) {
      throw new Error("测试模型缺失");
    }

    const switched = currentGateway().accept(
      command(`/model ${TEST_PROVIDER}/${modelId}`, "evt_model_set"),
    );

    if (!switched.accepted) {
      throw new Error("命令未被接受");
    }

    await currentGateway().drain();

    const cleared = currentGateway().accept(command("/model default", "evt_model_clear"));

    if (!cleared.accepted) {
      throw new Error("命令未被接受");
    }

    await currentGateway().drain();

    expect(turnText(cleared.turnId)).toContain("已清除默认模型");
    const config = await readConfig();
    expect(config.bots[0]).not.toHaveProperty("model");

    const before = await configText();
    const beforeStat = await stat(testEnv.paths.configPath);
    const repeated = currentGateway().accept(command("/model default", "evt_model_clear_again"));

    if (!repeated.accepted) {
      throw new Error("命令未被接受");
    }

    await currentGateway().drain();

    expect(turnText(repeated.turnId)).toContain("无需切换");
    expect(await configText()).toBe(before);
    expect((await stat(testEnv.paths.configPath)).mtimeMs).toBe(beforeStat.mtimeMs);
  });

  it("重复切换到同一模型时提示无需切换，文件不变", async () => {
    const testEnv = await setup();
    const modelId = providerModels()[1] ?? providerModels()[0];

    if (modelId === undefined) {
      throw new Error("测试模型缺失");
    }

    const first = currentGateway().accept(
      command(`/model ${TEST_PROVIDER}/${modelId}`, "evt_model_first_switch"),
    );

    if (!first.accepted) {
      throw new Error("命令未被接受");
    }

    await currentGateway().drain();

    const before = await configText();
    const beforeStat = await stat(testEnv.paths.configPath);
    const repeated = currentGateway().accept(
      command(`/model ${TEST_PROVIDER}/${modelId}`, "evt_model_repeat"),
    );

    if (!repeated.accepted) {
      throw new Error("命令未被接受");
    }

    await currentGateway().drain();

    expect(turnText(repeated.turnId)).toContain("无需切换");
    expect(await configText()).toBe(before);
    expect((await stat(testEnv.paths.configPath)).mtimeMs).toBe(beforeStat.mtimeMs);
  });

  it("白名单只含 /status 时非管理员被拒，管理员仍可切换", async () => {
    await setup(["/status"]);
    const before = await configText();
    const modelId = providerModels()[0];

    if (modelId === undefined) {
      throw new Error("测试模型缺失");
    }

    const refused = currentGateway().accept(
      command(`/model ${TEST_PROVIDER}/${modelId}`, "evt_model_not_allowed", USER_ID),
    );

    if (!refused.accepted) {
      throw new Error("命令未被接受");
    }

    await currentGateway().drain();

    expect(turnText(refused.turnId)).toContain("命令未授权");
    expect(await configText()).toBe(before);

    const allowed = currentGateway().accept(
      command(`/model ${TEST_PROVIDER}/${modelId}`, "evt_model_admin"),
    );

    if (!allowed.accepted) {
      throw new Error("命令未被接受");
    }

    await currentGateway().drain();

    expect(turnText(allowed.turnId)).toContain("已把默认模型切换为");
    expect((await readConfig()).bots[0]?.model).toEqual({ provider: TEST_PROVIDER, id: modelId });
  });
});
