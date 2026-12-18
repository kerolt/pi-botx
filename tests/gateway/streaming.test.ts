import { readFile } from "node:fs/promises";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { PiImConfig } from "../../src/core/config/schema.ts";
import { parsePiImConfig } from "../../src/core/config/schema.ts";
import type { GatewayEvent } from "../../src/core/gateway/events.ts";
import type { Gateway } from "../../src/core/gateway/gateway.ts";
import { inbound } from "./fixtures.ts";
import {
  ADMIN_ID,
  createGateway,
  createGatewayTestEnv,
  disposeGatewayTestEnv,
  type GatewayTestEnv,
  replyTextOf,
} from "./harness.ts";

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

async function setup(allow: string[] = ["/streaming"]): Promise<GatewayTestEnv> {
  env = await createGatewayTestEnv({ delayMs: 0 });
  const bot = env.bots[0];

  if (bot === undefined) {
    throw new Error("测试环境缺少 Bot");
  }

  const patched = {
    ...bot,
    access: { ...bot.access, commands: { allow } },
  };

  env.bots = [patched];
  env.config = { ...env.config, bots: [patched] };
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

function runCommand(text: string, eventId: string, senderId?: string): Promise<string> {
  const accepted = currentGateway().accept(
    inbound({
      eventId,
      ...(senderId === undefined ? {} : { senderId }),
      trigger: { kind: "command", command: text.split(/\s+/)[0] ?? text },
      blocks: [{ kind: "text", text }],
    }),
  );

  if (!accepted.accepted) {
    throw new Error("命令未被接受");
  }

  return currentGateway()
    .drain()
    .then(() => replyTextOf(events, accepted.turnId));
}

async function readConfig(): Promise<PiImConfig> {
  if (env === undefined) {
    throw new Error("测试环境未创建");
  }

  return parsePiImConfig(JSON.parse(await readFile(env.paths.configPath, "utf8")));
}

describe("/streaming 切换流式回复", () => {
  it("不带参数时展示当前设置", async () => {
    await setup();

    const text = await runCommand("/streaming", "evt_streaming_show");

    expect(text).toContain("流式回复");
    expect(text).toContain("当前");
    expect(text).toContain("开启");
  });

  it("管理员关闭后写入配置", async () => {
    await setup();

    const text = await runCommand("/streaming off", "evt_streaming_off", ADMIN_ID);

    expect(text).toContain("已关闭流式回复");
    expect((await readConfig()).bots[0]?.streaming).toBe(false);
    expect(currentGateway().getBot("support-bot")?.streaming).toBe(false);
  });

  it("非管理员切换被拒绝且配置未改写", async () => {
    await setup();

    const text = await runCommand("/streaming off", "evt_streaming_denied");

    expect(text).toContain("只有管理员可以切换流式回复");
    expect((await readConfig()).bots[0]?.streaming).toBeUndefined();
  });

  it("状态已一致时不改写配置", async () => {
    await setup();

    await runCommand("/streaming on", "evt_streaming_same", ADMIN_ID);
    const before = await readFile(env?.paths.configPath ?? "", "utf8");
    const text = await runCommand("/streaming on", "evt_streaming_same_again", ADMIN_ID);

    expect(text).toContain("无需切换");
    expect(await readFile(env?.paths.configPath ?? "", "utf8")).toBe(before);
  });
});
