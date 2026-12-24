import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { deliveryTargetKey } from "../../src/core/contracts/target.ts";
import type { GatewayEvent } from "../../src/core/gateway/events.ts";
import type { Gateway } from "../../src/core/gateway/gateway.ts";
import type { InteractionRecord } from "../../src/core/state/types.ts";
import { inbound } from "./fixtures.ts";
import {
  ADMIN_ID,
  createGateway,
  createGatewayTestEnv,
  disposeGatewayTestEnv,
  type GatewayTestEnv,
  GROUP_ID,
  readInteractionEvidence,
  requireTurn,
  USER_ID,
} from "./harness.ts";

const DIRECT_KEY = deliveryTargetKey(inbound({}).target);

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

async function setup(): Promise<GatewayTestEnv> {
  env = await createGatewayTestEnv();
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

async function waitFor(check: () => boolean, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;

  while (!check()) {
    if (Date.now() > deadline) {
      throw new Error("等待超时");
    }

    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

function startFlow(text: string, eventId: string, chatId?: string, chatType?: "group"): void {
  const acceptance = currentGateway().accept(
    inbound({
      eventId,
      ...(chatId === undefined ? {} : { chatId }),
      ...(chatType === undefined ? {} : { chatType }),
      ...(chatType === "group" ? { trigger: { kind: "mention" as const } } : {}),
      blocks: [{ kind: "text", text }],
    }),
  );

  requireTurn(acceptance);
}

async function pendingRequest(targetKey = DIRECT_KEY): Promise<InteractionRecord> {
  await waitFor(() => env?.state.interactions.findPending(targetKey) !== undefined);

  const record = env?.state.interactions.findPending(targetKey);

  if (record === undefined) {
    throw new Error("没有等待中的请求");
  }

  return record;
}

function answerOf(
  requestId: string,
  response: Parameters<Gateway["answerInteraction"]>[0]["response"],
  senderId = ADMIN_ID,
  isBot = false,
) {
  return {
    requestId,
    answeredBy: { id: senderId, isBot },
    response,
    answeredAt: "2026-12-03T08:35:00.000Z",
  };
}

describe("卡片回答：成功结算", () => {
  it("confirm 按钮把 true 交给扩展并写回状态库", async () => {
    const testEnv = await setup();
    startFlow("confirm-flow", "evt_card_confirm");
    const record = await pendingRequest();

    const outcome = currentGateway().answerInteraction(
      answerOf(record.requestId, { kind: "confirm", approved: true }),
    );

    expect(outcome).toMatchObject({ kind: "answered", requestId: record.requestId });
    await currentGateway().drain();

    expect(await readInteractionEvidence(testEnv)).toEqual([
      expect.objectContaining({ kind: "confirm", value: true }),
    ]);

    const stored = testEnv.state.interactions.find(record.requestId);
    expect(stored?.state).toBe("answered");
    expect(stored?.answerJson).toContain('"approved":true');
    expect(stored?.answerJson).toContain(ADMIN_ID);
  });

  it("confirm 的 false 与 select 的选项同样生效", async () => {
    const testEnv = await setup();
    startFlow("confirm-flow", "evt_card_false");
    const confirmRecord = await pendingRequest();

    currentGateway().answerInteraction(
      answerOf(confirmRecord.requestId, { kind: "confirm", approved: false }),
    );
    await currentGateway().drain();

    startFlow("select-flow", "evt_card_select");
    const selectRecord = await pendingRequest();

    const outcome = currentGateway().answerInteraction(
      answerOf(selectRecord.requestId, { kind: "select", optionIds: ["option-2"] }),
    );

    expect(outcome).toMatchObject({
      kind: "answered",
      prompt: JSON.parse(selectRecord.requestJson).prompt,
      summary: "已选择：生产环境",
    });
    await currentGateway().drain();

    expect(await readInteractionEvidence(testEnv)).toEqual([
      expect.objectContaining({ kind: "confirm", value: false }),
      expect.objectContaining({ kind: "select", value: "生产环境" }),
    ]);
  });

  it("群聊里白名单成员点按钮同样可以结算", async () => {
    const testEnv = await setup();
    const groupKey = deliveryTargetKey(inbound({ chatType: "group" }).target);
    startFlow("confirm-flow", "evt_card_group", GROUP_ID, "group");
    const record = await pendingRequest(groupKey);

    const outcome = currentGateway().answerInteraction(
      answerOf(record.requestId, { kind: "confirm", approved: true }, USER_ID),
    );

    expect(outcome).toMatchObject({ kind: "answered" });
    await currentGateway().drain();
    expect(testEnv.state.interactions.find(record.requestId)?.state).toBe("answered");
  });
});

describe("卡片回答：拒绝路径", () => {
  it("非白名单操作者被拒且请求保持等待", async () => {
    const testEnv = await setup();
    startFlow("confirm-flow", "evt_card_stranger");
    const record = await pendingRequest();

    const outcome = currentGateway().answerInteraction(
      answerOf(record.requestId, { kind: "confirm", approved: true }, "ou_stranger"),
    );

    expect(outcome).toMatchObject({ kind: "rejected" });
    expect(outcome.kind === "rejected" ? outcome.reason : "").toContain("私聊用户不在白名单");
    expect(testEnv.state.interactions.find(record.requestId)?.state).toBe("pending");
  });

  it("机器人操作者按 respondToBots 处理", async () => {
    const testEnv = await setup();
    startFlow("confirm-flow", "evt_card_bot");
    const record = await pendingRequest();

    const outcome = currentGateway().answerInteraction(
      answerOf(record.requestId, { kind: "confirm", approved: true }, "ou_robot", true),
    );

    expect(outcome).toMatchObject({ kind: "rejected" });
    expect(testEnv.state.interactions.find(record.requestId)?.state).toBe("pending");
  });

  it("选项不属于请求、单选多值、文本超长与类型不匹配都被拒绝", async () => {
    const testEnv = await setup();
    startFlow("select-flow", "evt_card_select_bad");
    const selectRecord = await pendingRequest();

    const unknownOption = currentGateway().answerInteraction(
      answerOf(selectRecord.requestId, { kind: "select", optionIds: ["option-9"] }),
    );
    const multiple = currentGateway().answerInteraction(
      answerOf(selectRecord.requestId, { kind: "select", optionIds: ["option-1", "option-2"] }),
    );
    const mismatch = currentGateway().answerInteraction(
      answerOf(selectRecord.requestId, { kind: "confirm", approved: true }),
    );

    expect(unknownOption.kind === "rejected" ? unknownOption.reason : "").toContain(
      "选项不属于该请求",
    );
    expect(multiple.kind === "rejected" ? multiple.reason : "").toContain("单选");
    expect(mismatch.kind === "rejected" ? mismatch.reason : "").toContain("回答类型与请求不一致");
    expect(testEnv.state.interactions.find(selectRecord.requestId)?.state).toBe("pending");

    currentGateway().answerInteraction(
      answerOf(selectRecord.requestId, { kind: "select", optionIds: ["option-1"] }),
    );
    await currentGateway().drain();

    startFlow("input-flow", "evt_card_text_long");
    const textRecord = await pendingRequest();
    const tooLong = currentGateway().answerInteraction(
      answerOf(textRecord.requestId, { kind: "text", text: "长".repeat(4097) }),
    );
    const empty = currentGateway().answerInteraction(
      answerOf(textRecord.requestId, { kind: "text", text: "   " }),
    );

    expect(tooLong.kind === "rejected" ? tooLong.reason : "").toContain("超过 4096 字");
    expect(empty.kind === "rejected" ? empty.reason : "").toContain("回答不能为空");
    expect(testEnv.state.interactions.find(textRecord.requestId)?.state).toBe("pending");
  });
});

describe("卡片回答：重复与过期", () => {
  it("重复点击返回已处理且不二次结算", async () => {
    const testEnv = await setup();
    startFlow("confirm-flow", "evt_card_dup");
    const record = await pendingRequest();
    const answer = answerOf(record.requestId, { kind: "confirm", approved: true });

    expect(currentGateway().answerInteraction(answer)).toMatchObject({ kind: "answered" });
    await currentGateway().drain();

    const settledAt = testEnv.state.interactions.find(record.requestId)?.settledAt;
    const again = currentGateway().answerInteraction(answer);

    expect(again).toMatchObject({ kind: "rejected" });
    expect(again.kind === "rejected" ? again.reason : "").toContain("已经处理");
    expect(testEnv.state.interactions.find(record.requestId)?.settledAt).toBe(settledAt);
    expect(await readInteractionEvidence(testEnv)).toHaveLength(1);
  });

  it("过期后点击返回拒绝且不改状态", async () => {
    const testEnv = await setup();
    startFlow("confirm-short", "evt_card_expired");
    const record = await pendingRequest();

    await waitFor(() => testEnv.state.interactions.find(record.requestId)?.state === "expired");

    const outcome = currentGateway().answerInteraction(
      answerOf(record.requestId, { kind: "confirm", approved: true }),
    );

    expect(outcome).toMatchObject({ kind: "rejected" });
    expect(outcome.kind === "rejected" ? outcome.reason : "").toContain("已经过期");
    expect(testEnv.state.interactions.find(record.requestId)?.state).toBe("expired");
  });

  it("请求不存在时返回拒绝结果", async () => {
    await setup();

    const outcome = currentGateway().answerInteraction(
      answerOf("req_missing", { kind: "confirm", approved: true }),
    );

    expect(outcome).toEqual({
      kind: "rejected",
      requestId: "req_missing",
      reason: "请求不存在或已处理",
    });
  });
});
