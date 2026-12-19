import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type AgentRuntime, startAgentRuntime } from "../../src/cli/setup.ts";
import { deliveryTargetKey } from "../../src/core/contracts/target.ts";
import { StateStore } from "../../src/core/state/store.ts";
import { inbound } from "../gateway/fixtures.ts";
import { type CliFixture, createCliFixture } from "./fixtures.ts";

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

describe("同一 agent directory 的重复启动", () => {
  it("后启动者在恢复队列前失败", async () => {
    runtime = await startAgentRuntime({ agentDir: fixture.agentDir });

    const message = inbound({
      eventId: "evt_second_start",
      blocks: [{ kind: "text", text: "第二个进程不应处理" }],
    });
    const targetKey = deliveryTargetKey(message.target);

    const state = StateStore.open({ path: join(fixture.paths.dataDir, "state.db") });
    state.transaction(() => {
      state.inboundEvents.insert({
        botId: message.target.botId,
        eventId: message.eventId,
        targetKey,
        receivedAt: message.receivedAt,
      });
      state.turns.enqueue({
        id: "turn_second_start",
        botId: message.target.botId,
        eventId: message.eventId,
        targetKey,
        createdAt: message.receivedAt,
        payloadJson: JSON.stringify(message),
      });
    });
    state.close();

    await expect(startAgentRuntime({ agentDir: fixture.agentDir })).rejects.toThrow(
      "已有 pi-botx 进程在运行",
    );

    // 第二个进程没有恢复队列：任务仍是 queued。
    const reopened = StateStore.open({ path: join(fixture.paths.dataDir, "state.db") });
    expect(reopened.turns.find("turn_second_start")?.state).toBe("queued");
    expect(reopened.bindings.list()).toEqual([]);
    reopened.close();
  });

  it("第一个进程停止后可以再次启动", async () => {
    runtime = await startAgentRuntime({ agentDir: fixture.agentDir });
    await runtime.stop();
    runtime = undefined;

    runtime = await startAgentRuntime({ agentDir: fixture.agentDir });

    expect(runtime.socketPath).toContain("control.sock");
  });

  it("关闭过程中拒绝第二次启动", async () => {
    await fixture.cleanup();
    fixture = await createCliFixture({ delayMs: 120 });
    runtime = await startAgentRuntime({ agentDir: fixture.agentDir });

    const accepted = runtime.gateway.accept(
      inbound({ eventId: "evt_stopping", blocks: [{ kind: "text", text: "执行中的任务" }] }),
    );

    if (!accepted.accepted) {
      throw new Error("入站消息未被接受");
    }

    const stopping = runtime.stop();
    runtime = undefined;

    // 停止过程中进程锁仍被持有，第二个进程必须失败。
    await expect(startAgentRuntime({ agentDir: fixture.agentDir })).rejects.toThrow(
      "已有 pi-botx 进程在运行",
    );

    await stopping;
  });
});
