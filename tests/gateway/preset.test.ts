import { readFile, rm, stat } from "node:fs/promises";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { writePiImConfigAtomic } from "../../src/core/config/store.ts";
import { deliveryTargetKey } from "../../src/core/contracts/target.ts";
import type { PersonaPreset } from "../../src/core/domain/persona.ts";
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

const reviewerPersona: PersonaPreset = {
  id: "reviewer",
  name: "代码审查员",
  description: "只关注改动风险",
  systemPrompt: "你是代码审查员，只报告会影响正确性的问题。",
};

const writerPersona: PersonaPreset = {
  id: "writer",
  name: "写作助手",
  systemPrompt: "你是写作助手，把技术内容写成短段落。",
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

interface SetupOptions {
  allow?: string[];
  configFileBots?: "empty";
  skipConfigFile?: boolean;
}

async function setup(options: SetupOptions = {}): Promise<GatewayTestEnv> {
  env = await createGatewayTestEnv({ personas: [defaultPersona, reviewerPersona, writerPersona] });
  const bot = env.bots[0];

  if (bot === undefined) {
    throw new Error("测试环境缺少 Bot");
  }

  const patched = {
    ...bot,
    access: {
      ...bot.access,
      commands: { allow: options.allow ?? ["/status"] },
    },
  };

  env.bots = [patched];
  env.config = { ...env.config, bots: [patched] };

  if (options.skipConfigFile === true) {
    await rm(env.paths.configPath);
  } else if (options.configFileBots === "empty") {
    await writePiImConfigAtomicFor(env, { ...env.config, bots: [] });
  } else {
    await writePiImConfigAtomicFor(env, env.config);
  }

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

async function writePiImConfigAtomicFor(
  testEnv: GatewayTestEnv,
  config: GatewayTestEnv["config"],
): Promise<void> {
  await writePiImConfigAtomic(testEnv.paths.configPath, config);
}

function turnText(turnId: string): string {
  return replyTextOf(events, turnId);
}

function currentBot() {
  const bot = env?.bots[0];

  if (bot === undefined) {
    throw new Error("测试环境缺少 Bot");
  }

  return bot;
}

async function readConfig(): Promise<{ bots: Array<{ id: string; personaId: string }> }> {
  if (env === undefined) {
    throw new Error("测试环境未创建");
  }

  return JSON.parse(await readFile(env.paths.configPath, "utf8")) as {
    bots: Array<{ id: string; personaId: string }>;
  };
}

async function configText(): Promise<string> {
  if (env === undefined) {
    throw new Error("测试环境未创建");
  }

  return readFile(env.paths.configPath, "utf8");
}

function bindingFor(chatId: string) {
  const target = inbound({ chatId }).target;

  return env?.state.bindings.findByTargetKey(deliveryTargetKey(target));
}

describe("/preset 切换人格", () => {
  it("管理员切换后写入配置，新会话使用新人格", async () => {
    const testEnv = await setup({ allow: ["/status", "/preset"] });

    const first = currentGateway().accept(
      inbound({
        eventId: "evt_preset_first",
        chatId: "oc_first",
        blocks: [{ kind: "text", text: "你好" }],
      }),
    );

    if (!first.accepted) {
      throw new Error("消息未被接受");
    }

    await currentGateway().drain();

    const oldBinding = bindingFor("oc_first");

    if (oldBinding === undefined) {
      throw new Error("旧会话未建立绑定");
    }

    const oldSessionFile = oldBinding.sessionFile;

    const switched = currentGateway().accept(
      inbound({
        eventId: "evt_preset_switch",
        senderId: ADMIN_ID,
        trigger: { kind: "command", command: "/preset" },
        blocks: [{ kind: "text", text: "/preset reviewer" }],
      }),
    );

    if (!switched.accepted) {
      throw new Error("命令未被接受");
    }

    await currentGateway().drain();

    expect(turnText(switched.turnId)).toContain("已把默认人格切换为 reviewer");
    expect(turnText(switched.turnId)).toContain("发送 /new");

    const config = await readConfig();
    expect(config.bots[0]?.personaId).toBe("reviewer");
    expect(
      testEnv.state.bindings.findByTargetKey(
        deliveryTargetKey(inbound({ chatId: "oc_first" }).target),
      ),
    ).toMatchObject({
      personaId: defaultPersona.id,
      sessionFile: oldSessionFile,
    });

    const second = currentGateway().accept(
      inbound({
        eventId: "evt_preset_second",
        chatId: "oc_second",
        blocks: [{ kind: "text", text: "再问一次" }],
      }),
    );

    if (!second.accepted) {
      throw new Error("消息未被接受");
    }

    await currentGateway().drain();

    const newBinding = bindingFor("oc_second");
    expect(newBinding?.personaId).toBe("reviewer");
    expect(newBinding?.sessionFile).not.toBe(oldSessionFile);
  });

  it("非管理员切换被拒绝且配置未改写", async () => {
    await setup({ allow: ["/status", "/preset"] });
    const before = await configText();

    const refused = currentGateway().accept(
      inbound({
        eventId: "evt_preset_user",
        senderId: USER_ID,
        trigger: { kind: "command", command: "/preset" },
        blocks: [{ kind: "text", text: "/preset reviewer" }],
      }),
    );

    if (!refused.accepted) {
      throw new Error("命令未被接受");
    }

    await currentGateway().drain();

    expect(turnText(refused.turnId)).toContain("只有管理员可以切换人格");
    expect(await configText()).toBe(before);
  });

  it("/preset 不带参数列出人格并标记当前项，不调用模型", async () => {
    const testEnv = await setup({ allow: ["/status", "/preset"] });

    const listed = currentGateway().accept(
      inbound({
        eventId: "evt_preset_list",
        trigger: { kind: "command", command: "/preset" },
        blocks: [{ kind: "text", text: "/preset" }],
      }),
    );

    if (!listed.accepted) {
      throw new Error("命令未被接受");
    }

    await currentGateway().drain();

    const text = turnText(listed.turnId);
    expect(text).toContain("当前默认人格：support-engineer（支持工程师）");
    expect(text).toContain("**reviewer**（代码审查员） — 只关注改动风险");
    expect(text).toContain("**writer**（写作助手）");
    expect(text).toContain("**support-engineer**（支持工程师）（当前）");
    expect(await readEvidence(testEnv)).toEqual([]);
  });

  it("/persona 别名与 /preset 行为一致，白名单可写别名", async () => {
    await setup({ allow: ["/persona"] });

    const switched = currentGateway().accept(
      inbound({
        eventId: "evt_persona_switch",
        senderId: ADMIN_ID,
        trigger: { kind: "command", command: "/persona" },
        blocks: [{ kind: "text", text: "/persona writer" }],
      }),
    );

    if (!switched.accepted) {
      throw new Error("命令未被接受");
    }

    await currentGateway().drain();

    expect(turnText(switched.turnId)).toContain("已把默认人格切换为 writer（写作助手）");
    expect((await readConfig()).bots[0]?.personaId).toBe("writer");
  });

  it("不存在的人格给提示且不写文件", async () => {
    await setup({ allow: ["/status", "/preset"] });
    const before = await configText();

    const missing = currentGateway().accept(
      inbound({
        eventId: "evt_preset_missing",
        senderId: ADMIN_ID,
        trigger: { kind: "command", command: "/preset" },
        blocks: [{ kind: "text", text: "/preset nobody" }],
      }),
    );

    if (!missing.accepted) {
      throw new Error("命令未被接受");
    }

    await currentGateway().drain();

    expect(turnText(missing.turnId)).toContain("人格不存在：nobody");
    expect(turnText(missing.turnId)).toContain("reviewer");
    expect(await configText()).toBe(before);
  });

  it("重复切换到当前人格时提示无需切换，不写文件", async () => {
    const testEnv = await setup({ allow: ["/status", "/preset"] });
    const before = await configText();
    const beforeStat = await stat(testEnv.paths.configPath);

    const repeated = currentGateway().accept(
      inbound({
        eventId: "evt_preset_same",
        senderId: ADMIN_ID,
        trigger: { kind: "command", command: "/preset" },
        blocks: [{ kind: "text", text: `/preset ${defaultPersona.id}` }],
      }),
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
    await setup({ allow: ["/status"] });
    const before = await configText();

    const refused = currentGateway().accept(
      inbound({
        eventId: "evt_preset_not_allowed",
        senderId: USER_ID,
        trigger: { kind: "command", command: "/preset" },
        blocks: [{ kind: "text", text: "/preset reviewer" }],
      }),
    );

    if (!refused.accepted) {
      throw new Error("命令未被接受");
    }

    await currentGateway().drain();

    expect(turnText(refused.turnId)).toContain("命令未授权");
    expect(await configText()).toBe(before);

    const allowed = currentGateway().accept(
      inbound({
        eventId: "evt_preset_admin",
        senderId: ADMIN_ID,
        trigger: { kind: "command", command: "/preset" },
        blocks: [{ kind: "text", text: "/preset reviewer" }],
      }),
    );

    if (!allowed.accepted) {
      throw new Error("命令未被接受");
    }

    await currentGateway().drain();

    expect(turnText(allowed.turnId)).toContain("已把默认人格切换为 reviewer");
    expect((await readConfig()).bots[0]?.personaId).toBe("reviewer");
  });

  it("配置文件中没有该 Bot 时切换失败，人格不变", async () => {
    const testEnv = await setup({ allow: ["/status", "/preset"], configFileBots: "empty" });

    const failed = currentGateway().accept(
      inbound({
        eventId: "evt_preset_no_bot",
        senderId: ADMIN_ID,
        trigger: { kind: "command", command: "/preset" },
        blocks: [{ kind: "text", text: "/preset reviewer" }],
      }),
    );

    if (!failed.accepted) {
      throw new Error("命令未被接受");
    }

    await currentGateway().drain();

    const turn = testEnv.state.turns.find(failed.turnId);
    expect(turn?.state).toBe("failed");
    expect(turn?.error).toContain("pi-botx service restart");
    expect((await readConfig()).bots).toEqual([]);

    const next = currentGateway().accept(
      inbound({
        eventId: "evt_preset_after_fail",
        chatId: "oc_after_fail",
        blocks: [{ kind: "text", text: "继续" }],
      }),
    );

    if (!next.accepted) {
      throw new Error("消息未被接受");
    }

    await currentGateway().drain();

    expect(currentBot().personaId).toBe(defaultPersona.id);
    expect(bindingFor("oc_after_fail")?.personaId).toBe(defaultPersona.id);
  });

  it("配置文件缺失时切换失败，提示重启服务", async () => {
    const testEnv = await setup({ allow: ["/status", "/preset"], skipConfigFile: true });

    const failed = currentGateway().accept(
      inbound({
        eventId: "evt_preset_no_config",
        senderId: ADMIN_ID,
        trigger: { kind: "command", command: "/preset" },
        blocks: [{ kind: "text", text: "/preset reviewer" }],
      }),
    );

    if (!failed.accepted) {
      throw new Error("命令未被接受");
    }

    await currentGateway().drain();

    const turn = testEnv.state.turns.find(failed.turnId);
    expect(turn?.state).toBe("failed");
    expect(turn?.error).toContain("pi-botx service restart");
    expect(currentBot().personaId).toBe(defaultPersona.id);
  });
});
