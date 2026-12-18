import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { type AgentRuntime, startAgentRuntime } from "../../src/cli/setup.ts";
import { deliveryTargetKey } from "../../src/core/contracts/target.ts";
import { GatewayError } from "../../src/core/gateway/errors.ts";
import { StateStore } from "../../src/core/state/store.ts";
import { type CliFixture, createCliFixture } from "../cli/fixtures.ts";
import { inbound } from "./fixtures.ts";
import {
  createGateway,
  createGatewayTestEnv,
  disposeGatewayTestEnv,
  type GatewayTestEnv,
  readEvidence,
  seedQueuedTurn,
} from "./harness.ts";

let env: GatewayTestEnv | undefined;
let fixture: CliFixture | undefined;
let runtime: AgentRuntime | undefined;

afterEach(async () => {
  if (runtime !== undefined) {
    await runtime.stop();
    runtime = undefined;
  }

  if (env !== undefined) {
    await disposeGatewayTestEnv(env);
    env = undefined;
  }

  if (fixture !== undefined) {
    await fixture.cleanup();
    fixture = undefined;
  }
});

describe("网关接收与调度时机", () => {
  it("关闭调度时只持久化，不领取恢复任务", async () => {
    env = await createGatewayTestEnv({ delayMs: 20 });
    const gateway = createGateway(env);
    const message = inbound({
      eventId: "evt_deferred",
      blocks: [{ kind: "text", text: "恢复的任务" }],
    });

    seedQueuedTurn(env, message, "turn_deferred");
    gateway.start({ schedule: false });

    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(env.state.turns.find("turn_deferred")?.state).toBe("queued");
    expect(await readEvidence(env)).toEqual([]);

    gateway.resumeScheduling();
    await gateway.drain();

    expect(env.state.turns.find("turn_deferred")?.state).toBe("succeeded");
    expect((await readEvidence(env))[0]?.text).toBe("恢复的任务");

    await gateway.stop();
  });

  it("调度开启期间的入站消息立即处理", async () => {
    env = await createGatewayTestEnv();
    const gateway = createGateway(env);
    gateway.start();

    const accepted = gateway.accept(inbound({ eventId: "evt_ready" }));
    expect(accepted.accepted).toBe(true);
    await gateway.drain();

    if (accepted.accepted) {
      expect(env.state.turns.find(accepted.turnId)?.state).toBe("succeeded");
    }

    await gateway.stop();
  });

  it("暂不调度时仍然持久接收入站消息", async () => {
    env = await createGatewayTestEnv();
    const gateway = createGateway(env);
    gateway.start({ schedule: false });

    const accepted = gateway.accept(inbound({ eventId: "evt_persisted" }));
    expect(accepted.accepted).toBe(true);

    if (accepted.accepted) {
      expect(env.state.turns.find(accepted.turnId)?.state).toBe("queued");
    }

    gateway.resumeScheduling();
    await gateway.drain();

    if (accepted.accepted) {
      expect(env.state.turns.find(accepted.turnId)?.state).toBe("succeeded");
    }

    await gateway.stop();
  });

  it("暂停后拒绝新入站并等待执行中的任务", async () => {
    env = await createGatewayTestEnv({ delayMs: 40 });
    const gateway = createGateway(env);
    gateway.start();

    const accepted = gateway.accept(inbound({ eventId: "evt_pause" }));
    await gateway.pause();

    expect(() => gateway.accept(inbound({ eventId: "evt_after_pause" }))).toThrow(GatewayError);
    expect(() => gateway.accept(inbound({ eventId: "evt_after_pause" }))).toThrow("网关尚未启动");

    if (accepted.accepted) {
      expect(env.state.turns.find(accepted.turnId)?.state).toBe("succeeded");
    }

    await gateway.stop();
  });
});

describe("运行生命周期", () => {
  it("启动时恢复排队任务，停止后关闭 Socket 与数据库", async () => {
    fixture = await createCliFixture();
    const statePath = join(fixture.paths.dataDir, "state.db");
    const message = inbound({
      eventId: "evt_lifecycle",
      blocks: [{ kind: "text", text: "生命周期消息" }],
    });
    const targetKey = deliveryTargetKey(message.target);

    const seeded = StateStore.open({ path: statePath });
    seeded.transaction(() => {
      seeded.inboundEvents.insert({
        botId: "support-bot",
        eventId: message.eventId,
        targetKey,
        receivedAt: message.receivedAt,
      });
      seeded.turns.enqueue({
        id: "turn_lifecycle",
        botId: "support-bot",
        eventId: message.eventId,
        targetKey,
        createdAt: message.receivedAt,
        payloadJson: JSON.stringify(message),
      });
    });
    seeded.close();

    runtime = await startAgentRuntime({ agentDir: fixture.agentDir });
    await runtime.gateway.drain();
    await runtime.delivery.drain();

    expect(runtime.state.turns.find("turn_lifecycle")?.state).toBe("succeeded");
    expect(runtime.channelManager.size).toBe(0);

    await runtime.stop();
    runtime = undefined;

    const reopened = StateStore.open({ path: statePath });
    expect(reopened.turns.find("turn_lifecycle")?.state).toBe("succeeded");
    reopened.close();
  });
});
