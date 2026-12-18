import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import type { PersonaPreset } from "../../src/core/domain/persona.ts";
import { GatewayError } from "../../src/core/gateway/errors.ts";
import type { GatewayEvent } from "../../src/core/gateway/events.ts";
import { Gateway } from "../../src/core/gateway/gateway.ts";
import { inbound } from "./fixtures.ts";
import {
  createGateway,
  createGatewayTestEnv,
  defaultPersona,
  disposeGatewayTestEnv,
  type GatewayTestEnv,
  type GatewayTestEnvOptions,
  readEvidence,
  seedQueuedTurn,
  targetKeyOf,
} from "./harness.ts";

let env: GatewayTestEnv | undefined;
let gateway: Gateway | undefined;
let events: GatewayEvent[] = [];

afterEach(async () => {
  await gateway?.stop();
  gateway = undefined;

  if (env !== undefined) {
    await disposeGatewayTestEnv(env);
    env = undefined;
  }

  events = [];
});

async function start(
  options: GatewayTestEnvOptions = {},
  personas?: ReadonlyMap<string, PersonaPreset>,
): Promise<GatewayTestEnv> {
  env = await createGatewayTestEnv(options);
  gateway = createGateway(env, personas);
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

function currentEnv(): GatewayTestEnv {
  if (env === undefined) {
    throw new Error("测试环境未创建");
  }

  return env;
}

describe("队列调度", () => {
  it("遵守全局并发上限", async () => {
    const testEnv = await start({ maxConcurrentTurns: 1, delayMs: 60 });
    let active = 0;
    let maxActive = 0;
    const finished: string[] = [];

    currentGateway().subscribe((event) => {
      if (event.type === "turn_started") {
        active += 1;
        maxActive = Math.max(maxActive, active);
      } else if (event.type === "turn_finished") {
        active -= 1;
        finished.push(event.state);
      }
    });

    currentGateway().accept(inbound({ eventId: "evt_a1", chatId: "oc_direct" }));
    currentGateway().accept(inbound({ eventId: "evt_b1", chatId: "oc_direct_b" }));
    currentGateway().accept(inbound({ eventId: "evt_a2", chatId: "oc_direct" }));

    await currentGateway().drain();

    expect(maxActive).toBe(1);
    expect(finished).toEqual(["succeeded", "succeeded", "succeeded"]);
    expect(await readEvidence(testEnv)).toHaveLength(3);
  });

  it("同一目标串行，不同目标可以并行", async () => {
    await start({ maxConcurrentTurns: 2, delayMs: 60 });
    const targetA = targetKeyOf(inbound({ chatId: "oc_direct" }));
    const targetB = targetKeyOf(inbound({ chatId: "oc_direct_b" }));

    currentGateway().accept(inbound({ eventId: "evt_a1", chatId: "oc_direct" }));
    currentGateway().accept(inbound({ eventId: "evt_b1", chatId: "oc_direct_b" }));
    currentGateway().accept(inbound({ eventId: "evt_a2", chatId: "oc_direct" }));

    await currentGateway().drain();

    const sequence = (targetKey: string): string[] =>
      events
        .filter(
          (event) =>
            (event.type === "turn_started" || event.type === "turn_finished") &&
            event.targetKey === targetKey,
        )
        .map((event) => (event.type === "turn_started" ? "started" : "finished"));

    expect(sequence(targetA)).toEqual(["started", "finished", "started", "finished"]);
    expect(sequence(targetB)).toEqual(["started", "finished"]);
  });

  it("存在 unknown 时阻塞后续任务，显式丢弃后继续", async () => {
    env = await createGatewayTestEnv();
    const oldMessage = inbound({ eventId: "evt_old", blocks: [{ kind: "text", text: "旧消息" }] });
    const targetKey = targetKeyOf(oldMessage);

    seedQueuedTurn(env, oldMessage, "turn_old");
    env.state.turns.claimNext(targetKey);
    env.state.turns.updateState("turn_old", "unknown", { error: "结果未知" });

    gateway = createGateway(env);
    gateway.subscribe((event) => events.push(event));
    gateway.start();

    const accepted = gateway.accept(
      inbound({ eventId: "evt_new", blocks: [{ kind: "text", text: "新消息" }] }),
    );
    expect(accepted.accepted).toBe(true);

    if (!accepted.accepted) {
      throw new Error("消息未被接受");
    }

    await gateway.drain();

    expect(await readEvidence(env)).toEqual([]);
    expect(env.state.turns.find(accepted.turnId)?.state).toBe("queued");

    env.state.turns.resolveUnknown("turn_old", "discard");
    gateway.scheduler.wake();
    await gateway.drain();

    const evidence = await readEvidence(env);
    expect(evidence).toHaveLength(1);
    expect(evidence[0]?.text).toBe("新消息");
    expect(env.state.turns.find(accepted.turnId)?.state).toBe("succeeded");
  });

  it("启动时恢复 queued 任务", async () => {
    env = await createGatewayTestEnv();
    const message = inbound({
      eventId: "evt_restart",
      blocks: [{ kind: "text", text: "重启前排队的消息" }],
    });
    seedQueuedTurn(env, message, "turn_restart");

    gateway = createGateway(env);
    gateway.start();
    await gateway.drain();

    expect(env.state.turns.find("turn_restart")?.state).toBe("succeeded");

    const evidence = await readEvidence(env);
    expect(evidence).toHaveLength(1);
    expect(evidence[0]?.text).toBe("重启前排队的消息");
  });
});

describe("人格快照与会话恢复", () => {
  it("新会话保存完整人格定义，恢复时使用快照", async () => {
    const testEnv = await start();
    const targetKey = targetKeyOf(inbound());

    currentGateway().accept(inbound({ eventId: "evt_p1" }));
    await currentGateway().drain();

    const binding = testEnv.state.bindings.require(targetKey);
    expect(binding.personaDefinition).toBeDefined();
    expect(JSON.parse(binding.personaDefinition ?? "{}").systemPrompt).toBe(
      defaultPersona.systemPrompt,
    );
    expect(currentGateway().session(targetKey)?.systemPrompt).toContain(
      defaultPersona.systemPrompt,
    );

    await currentGateway().stop();
    gateway = undefined;

    const updatedPersona: PersonaPreset = {
      ...defaultPersona,
      systemPrompt: "更新后的人格正文。",
    };
    gateway = createGateway(testEnv, new Map([[updatedPersona.id, updatedPersona]]));
    gateway.start();

    gateway.accept(inbound({ eventId: "evt_p2", blocks: [{ kind: "text", text: "第二条" }] }));
    await gateway.drain();

    const reopened = gateway.session(targetKey);
    expect(reopened?.systemPrompt).toContain(defaultPersona.systemPrompt);
    expect(reopened?.systemPrompt).not.toContain(updatedPersona.systemPrompt);
  });
});

describe("GatewayEvent 与终态", () => {
  it("运行时事件附带 turnId 与 targetKey，成功写入 succeeded", async () => {
    await start();

    const accepted = currentGateway().accept(inbound({ eventId: "evt_done" }));
    await currentGateway().drain();

    if (!accepted.accepted) {
      throw new Error("消息未被接受");
    }

    const started = events.find(
      (event) => event.type === "turn_started" && event.turnId === accepted.turnId,
    );
    const finished = events.find(
      (event) => event.type === "turn_finished" && event.turnId === accepted.turnId,
    );

    expect(started).toMatchObject({ targetKey: accepted.targetKey, botId: "support-bot" });
    expect(finished).toMatchObject({ targetKey: accepted.targetKey, state: "succeeded" });
    expect(currentEnv().state.turns.find(accepted.turnId)?.state).toBe("succeeded");
  });

  it("读取入站图片失败时写入 failed", async () => {
    const testEnv = await start();

    const accepted = currentGateway().accept(
      inbound({
        eventId: "evt_failed",
        blocks: [
          {
            kind: "image",
            source: { kind: "localPath", path: join(testEnv.root, "missing.png") },
            mimeType: "image/png",
          },
        ],
      }),
    );
    await currentGateway().drain();

    if (!accepted.accepted) {
      throw new Error("消息未被接受");
    }

    const turn = currentEnv().state.turns.find(accepted.turnId);
    expect(turn?.state).toBe("failed");
    expect(turn?.error).toContain("ENOENT");
    expect(currentEnv().state.bindings.list()).toEqual([]);

    const finished = events.find(
      (event) => event.type === "turn_finished" && event.turnId === accepted.turnId,
    );
    expect(finished).toMatchObject({ state: "failed" });
  });

  it("状态库写入失败时 drain 立即拒绝且不保留延迟错误", async () => {
    const testEnv = await start({ delayMs: 60 });
    const accepted = currentGateway().accept(inbound({ eventId: "evt_db_failure" }));

    if (!accepted.accepted) {
      throw new Error("消息未被接受");
    }

    const raw = new DatabaseSync(testEnv.statePath);
    raw.prepare("DELETE FROM turns WHERE id = ?").run(accepted.turnId);
    raw.close();

    await expect(currentGateway().drain()).rejects.toThrow(`Turn 不存在：${accepted.turnId}`);
    expect(events.filter((event) => event.type === "turn_finished")).toEqual([]);

    // 失败没有保存到调度器状态，后续 drain 直接完成。
    await expect(currentGateway().drain()).resolves.toBeUndefined();
  });
});

describe("启动校验", () => {
  it("拒绝不存在的人格与凭据", async () => {
    const testEnv = await createGatewayTestEnv();
    env = testEnv;

    expect(() => createGateway(testEnv, new Map())).toThrow(GatewayError);
    expect(() => createGateway(testEnv, new Map())).toThrow("引用了不存在的人格");

    expect(
      () =>
        new Gateway({
          config: testEnv.config,
          state: testEnv.state,
          runtime: testEnv.runtime,
          personas: testEnv.personas,
          credentials: {},
          paths: testEnv.paths,
        }),
    ).toThrow("引用了不存在的凭据");
  });
});
