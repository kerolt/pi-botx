import { mkdir, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { deliveryTargetKey } from "../../src/core/contracts/target.ts";
import type { Gateway } from "../../src/core/gateway/gateway.ts";
import { inbound } from "./fixtures.ts";
import {
  ADMIN_ID,
  createGateway,
  createGatewayTestEnv,
  disposeGatewayTestEnv,
  type GatewayTestEnv,
} from "./harness.ts";

let env: GatewayTestEnv | undefined;
let gateway: Gateway | undefined;

beforeEach(() => {
  env = undefined;
  gateway = undefined;
});

afterEach(async () => {
  await gateway?.stop();
  gateway = undefined;

  if (env !== undefined) {
    await disposeGatewayTestEnv(env);
    env = undefined;
  }
});

async function setup(delayMs = 0): Promise<GatewayTestEnv> {
  env = await createGatewayTestEnv({ delayMs, maxConcurrentTurns: 2 });
  gateway = createGateway(env);
  gateway.start();

  return env;
}

function currentGateway(): Gateway {
  if (gateway === undefined) {
    throw new Error("网关未创建");
  }

  return gateway;
}

function groupMessage(threadId: string, eventId: string): ReturnType<typeof inbound> {
  return inbound({
    eventId,
    chatType: "group",
    threadId,
    blocks: [{ kind: "text", text: "你好" }],
  });
}

function adminWorkspaceCommand(threadId: string, path: string, eventId: string) {
  return inbound({
    eventId,
    chatType: "group",
    threadId,
    senderId: ADMIN_ID,
    trigger: { kind: "command", command: "/workspace", via: "mention" },
    blocks: [{ kind: "text", text: `/workspace ${path}` }],
  });
}

describe("会话重新打开", () => {
  it("切换聊天工作区后其他话题用同一会话文件与新 cwd 重新打开", async () => {
    const testEnv = await setup();
    const targetA = groupMessage("omt_a", "evt_reopen_a_1").target;
    const targetB = groupMessage("omt_b", "evt_reopen_b_1").target;
    const targetKeyA = deliveryTargetKey(targetA);
    const targetKeyB = deliveryTargetKey(targetB);

    currentGateway().accept(groupMessage("omt_a", "evt_reopen_a_1"));
    currentGateway().accept(groupMessage("omt_b", "evt_reopen_b_1"));
    await currentGateway().drain();

    const bindingA = testEnv.state.bindings.require(targetKeyA);
    const bindingB = testEnv.state.bindings.require(targetKeyB);
    const firstHandleB = currentGateway().session(targetKeyB);

    if (firstHandleB === undefined) {
      throw new Error("话题 B 会话未加载");
    }

    const other = join(testEnv.root, "reopen-workspace");
    await mkdir(other, { recursive: true });

    currentGateway().accept(adminWorkspaceCommand("omt_a", other, "evt_reopen_ws"));
    await currentGateway().drain();

    // 只释放当前话题的句柄，其他话题等到下一条消息再重新打开。
    expect(currentGateway().session(targetKeyB)).toBe(firstHandleB);

    currentGateway().accept(groupMessage("omt_b", "evt_reopen_b_2"));
    await currentGateway().drain();

    const reopenedB = currentGateway().session(targetKeyB);

    if (reopenedB === undefined) {
      throw new Error("话题 B 会话未重新打开");
    }

    expect(reopenedB).not.toBe(firstHandleB);
    expect(reopenedB.sessionFile).toBe(bindingB.sessionFile);
    expect(reopenedB.session.sessionManager.getCwd()).toBe(other);
    expect(testEnv.state.bindings.require(targetKeyB).sessionFile).toBe(bindingB.sessionFile);

    currentGateway().accept(groupMessage("omt_a", "evt_reopen_a_2"));
    await currentGateway().drain();

    const reopenedA = currentGateway().session(targetKeyA);

    if (reopenedA === undefined) {
      throw new Error("话题 A 会话未重新打开");
    }

    expect(reopenedA.sessionFile).toBe(bindingA.sessionFile);
    expect(reopenedA.session.sessionManager.getCwd()).toBe(other);
  });

  it("写入 AGENTS.md 或只修改 mtime 后重新打开并更新系统提示", async () => {
    const testEnv = await setup();
    const message = inbound({ eventId: "evt_reopen_direct_1" });
    const targetKey = deliveryTargetKey(message.target);

    currentGateway().accept(message);
    await currentGateway().drain();

    const binding = testEnv.state.bindings.require(targetKey);
    const first = currentGateway().session(targetKey);

    if (first === undefined) {
      throw new Error("会话未加载");
    }

    expect(first.systemPrompt).not.toContain("新的项目规则");

    const agentsPath = join(testEnv.workspace, "AGENTS.md");
    await writeFile(agentsPath, "# 项目说明\n\n新的项目规则\n", "utf8");

    currentGateway().accept(inbound({ eventId: "evt_reopen_direct_2" }));
    await currentGateway().drain();

    const second = currentGateway().session(targetKey);

    if (second === undefined) {
      throw new Error("会话未重新打开");
    }

    expect(second).not.toBe(first);
    expect(second.sessionFile).toBe(binding.sessionFile);
    expect(second.systemPrompt).toContain("新的项目规则");

    const changedTime = new Date(Date.now() + 5000);
    await utimes(agentsPath, changedTime, changedTime);

    currentGateway().accept(inbound({ eventId: "evt_reopen_direct_3" }));
    await currentGateway().drain();

    const third = currentGateway().session(targetKey);

    if (third === undefined) {
      throw new Error("会话未重新打开");
    }

    expect(third).not.toBe(second);
    expect(third.sessionFile).toBe(binding.sessionFile);
    expect(third.systemPrompt).toContain("新的项目规则");
  });

  it("同群不同话题的回合可以并行执行", async () => {
    const testEnv = await setup(400);
    const first = currentGateway().accept(groupMessage("omt_parallel_a", "evt_parallel_a"));
    const second = currentGateway().accept(groupMessage("omt_parallel_b", "evt_parallel_b"));

    if (!first.accepted || !second.accepted) {
      throw new Error("消息未被接受");
    }

    await waitFor(() => {
      const firstState = testEnv.state.turns.find(first.turnId)?.state;
      const secondState = testEnv.state.turns.find(second.turnId)?.state;

      return firstState === "running" && secondState === "running";
    });

    await currentGateway().drain();

    expect(testEnv.state.turns.find(first.turnId)?.state).toBe("succeeded");
    expect(testEnv.state.turns.find(second.turnId)?.state).toBe("succeeded");
  });
});

async function waitFor(predicate: () => boolean, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;

  while (!predicate()) {
    if (Date.now() > deadline) {
      throw new Error("等待条件超时");
    }

    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}
