import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { deliveryTargetKey } from "../../src/core/contracts/target.ts";
import { renderTextBlock } from "../../src/core/delivery/reply-render.ts";
import type { GatewayEvent } from "../../src/core/gateway/events.ts";
import type { Gateway } from "../../src/core/gateway/gateway.ts";
import type { InteractionRecord } from "../../src/core/state/types.ts";
import { inbound } from "./fixtures.ts";
import {
  createGateway,
  createGatewayTestEnv,
  disposeGatewayTestEnv,
  type GatewayTestEnv,
  GROUP_ID,
  readEvidence,
  readInteractionEvidence,
  requireTurn,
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

function notices(): string[] {
  return events
    .filter((event): event is Extract<GatewayEvent, { type: "notice" }> => event.type === "notice")
    .map((event) =>
      event.content.kind === "reply"
        ? renderTextBlock(event.content.reply, true).text
        : event.content.text,
    );
}

/** 交互提问的纯文本形态；网关在测试环境不接适配器，因此按降级文本断言。 */
function questions(): string[] {
  return events
    .filter(
      (event): event is Extract<GatewayEvent, { type: "interaction_request" }> =>
        event.type === "interaction_request",
    )
    .map((event) => event.text);
}

function startFlow(text: string, eventId: string, targetKey = DIRECT_KEY): void {
  const acceptance = currentGateway().accept(
    inbound({ eventId, blocks: [{ kind: "text", text }] }),
  );

  if (targetKey !== DIRECT_KEY) {
    throw new Error("非默认目标键需要显式构造入站消息");
  }

  requireTurn(acceptance);
}

function pendingOf(targetKey = DIRECT_KEY): InteractionRecord | undefined {
  return env?.state.interactions.findPending(targetKey);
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

describe("交互请求：confirm", () => {
  it("回复“是”后扩展收到 true，请求落库为 answered 且不产生新回合", async () => {
    const testEnv = await setup();
    startFlow("confirm-flow", "evt_confirm_1");

    await waitFor(() => questions().length > 0);

    const question = questions()[0] ?? "";
    expect(question).toContain("部署确认");
    expect(question).toContain("是否继续部署？");
    expect(question).toContain("请回复 是 或 否");
    expect(pendingOf()?.state).toBe("pending");

    const answered = currentGateway().accept(
      inbound({ eventId: "evt_confirm_answer", blocks: [{ kind: "text", text: "是" }] }),
    );

    expect(answered).toMatchObject({ accepted: true, kind: "interaction", answered: true });
    await currentGateway().drain();

    const pending = pendingOf();
    expect(pending).toBeUndefined();
    const records = testEnv.state.interactions.listByTarget(DIRECT_KEY);
    expect(records).toHaveLength(1);
    expect(records[0]?.state).toBe("answered");
    expect(records[0]?.answerJson).toContain('"approved":true');

    const evidence = await readInteractionEvidence(testEnv);
    expect(evidence).toEqual([expect.objectContaining({ kind: "confirm", value: true })]);

    // 回答不创建 Turn，也不进入模型。
    expect(testEnv.state.turns.listByTarget(DIRECT_KEY)).toHaveLength(1);
    expect(await readEvidence(testEnv)).toEqual([]);
  });

  it("回复“否”后扩展收到 false", async () => {
    const testEnv = await setup();
    startFlow("confirm-flow", "evt_confirm_no");

    await waitFor(() => questions().length > 0);
    currentGateway().accept(
      inbound({ eventId: "evt_confirm_no_answer", blocks: [{ kind: "text", text: "否" }] }),
    );
    await currentGateway().drain();

    const evidence = await readInteractionEvidence(testEnv);
    expect(evidence).toEqual([expect.objectContaining({ kind: "confirm", value: false })]);
    expect(testEnv.state.interactions.listByTarget(DIRECT_KEY)[0]?.state).toBe("answered");
  });
});

describe("交互请求：select", () => {
  it("序号与选项 ID 都能选中，越界只回提示", async () => {
    const testEnv = await setup();
    startFlow("select-flow", "evt_select_1");

    await waitFor(() => questions().length > 0);
    const question = questions()[0] ?? "";
    expect(question).toContain("1. 开发环境");
    expect(question).toContain("2. 生产环境");

    const outOfRange = currentGateway().accept(
      inbound({ eventId: "evt_select_bad", blocks: [{ kind: "text", text: "5" }] }),
    );

    expect(outOfRange).toMatchObject({ accepted: true, kind: "interaction", answered: false });
    expect(notices().at(-1)).toContain("请回复序号或选项 ID");
    expect(pendingOf()?.state).toBe("pending");

    currentGateway().accept(
      inbound({ eventId: "evt_select_index", blocks: [{ kind: "text", text: "2" }] }),
    );
    await currentGateway().drain();

    expect(await readInteractionEvidence(testEnv)).toEqual([
      expect.objectContaining({ kind: "select", value: "生产环境" }),
    ]);

    startFlow("select-flow", "evt_select_2");
    await waitFor(() => pendingOf() !== undefined);
    currentGateway().accept(
      inbound({ eventId: "evt_select_id", blocks: [{ kind: "text", text: "option-1" }] }),
    );
    await currentGateway().drain();

    expect(await readInteractionEvidence(testEnv)).toEqual([
      expect.objectContaining({ kind: "select", value: "生产环境" }),
      expect.objectContaining({ kind: "select", value: "开发环境" }),
    ]);
  });

  it("去掉对话框选项的序号前缀，回答仍回传原始文本", async () => {
    const testEnv = await setup();
    startFlow("select-numbered", "evt_select_numbered");

    await waitFor(() => questions().length > 0);

    const request = events.find(
      (event): event is Extract<GatewayEvent, { type: "interaction_request" }> =>
        event.type === "interaction_request",
    );

    expect(request?.request.input).toEqual({
      kind: "select",
      options: [
        { id: "option-1", label: "开发环境 — 本地调试" },
        { id: "option-2", label: "生产环境" },
      ],
    });

    currentGateway().accept(
      inbound({ eventId: "evt_select_numbered_answer", blocks: [{ kind: "text", text: "1" }] }),
    );
    await currentGateway().drain();

    expect(await readInteractionEvidence(testEnv)).toEqual([
      expect.objectContaining({ kind: "select", value: "1. 开发环境 — 本地调试" }),
    ]);
  });
});

describe("交互请求：text", () => {
  it("回复全文交给扩展，超过长度上限时提示且不结算", async () => {
    const testEnv = await setup();
    startFlow("input-flow", "evt_input_1");

    await waitFor(() => questions().length > 0);

    const tooLong = "长".repeat(4097);
    const rejected = currentGateway().accept(
      inbound({ eventId: "evt_input_long", blocks: [{ kind: "text", text: tooLong }] }),
    );

    expect(rejected).toMatchObject({ accepted: true, kind: "interaction", answered: false });
    expect(notices().at(-1)).toContain("超过 4096 字");
    expect(pendingOf()?.state).toBe("pending");

    currentGateway().accept(
      inbound({ eventId: "evt_input_ok", blocks: [{ kind: "text", text: "这是一段回答" }] }),
    );
    await currentGateway().drain();

    expect(await readInteractionEvidence(testEnv)).toEqual([
      expect.objectContaining({ kind: "input", value: "这是一段回答" }),
    ]);
  });
});

describe("交互请求：过期与会话释放", () => {
  it("到点后状态变为 expired，扩展拿到取消值并收到过期提示", async () => {
    const testEnv = await setup();
    startFlow("confirm-short", "evt_short_1");

    await waitFor(
      () => testEnv.state.interactions.listByTarget(DIRECT_KEY)[0]?.state === "expired",
    );
    await currentGateway().drain();

    expect(pendingOf()).toBeUndefined();
    expect(notices().at(-1)).toContain("已过期");
    expect(await readInteractionEvidence(testEnv)).toEqual([
      expect.objectContaining({ kind: "confirm", value: false }),
    ]);
  });

  it("会话释放时等待中的请求变为 cancelled", async () => {
    const testEnv = await setup();
    startFlow("confirm-flow", "evt_dispose_1");

    await waitFor(() => pendingOf() !== undefined);
    currentGateway().session(DIRECT_KEY)?.dispose();
    await currentGateway().drain();

    expect(testEnv.state.interactions.listByTarget(DIRECT_KEY)[0]?.state).toBe("cancelled");
    expect(await readInteractionEvidence(testEnv)).toEqual([
      expect.objectContaining({ kind: "confirm", value: false }),
    ]);
  });

  it("网关停止时等待中的请求变为 cancelled", async () => {
    const testEnv = await setup();
    startFlow("confirm-flow", "evt_stop_1");

    await waitFor(() => pendingOf() !== undefined);

    const runningGateway = currentGateway();
    gateway = undefined;
    await runningGateway.stop();

    expect(testEnv.state.interactions.listByTarget(DIRECT_KEY)[0]?.state).toBe("cancelled");
  });
});

describe("交互回答的访问策略与去重", () => {
  it("白名单外发送者被拒，请求保持等待", async () => {
    const testEnv = await setup();
    startFlow("confirm-flow", "evt_access_1");

    await waitFor(() => pendingOf() !== undefined);

    const rejected = currentGateway().accept(
      inbound({
        eventId: "evt_access_rejected",
        senderId: "ou_stranger",
        blocks: [{ kind: "text", text: "是" }],
      }),
    );

    expect(rejected).toMatchObject({ accepted: false, reason: "sender_not_allowed" });
    expect(pendingOf()?.state).toBe("pending");

    currentGateway().accept(
      inbound({ eventId: "evt_access_answer", blocks: [{ kind: "text", text: "是" }] }),
    );
    await currentGateway().drain();
    expect(testEnv.state.interactions.listByTarget(DIRECT_KEY)[0]?.state).toBe("answered");
  });

  it("群聊回答不需要 @机器人，群不在白名单时拒绝", async () => {
    const testEnv = await setup();
    const groupMessage = inbound({
      eventId: "evt_group_flow",
      chatType: "group",
      trigger: { kind: "mention" },
      blocks: [{ kind: "text", text: "confirm-flow" }],
    });
    const groupKey = deliveryTargetKey(groupMessage.target);

    const started = currentGateway().accept(groupMessage);

    expect(started).toMatchObject({ accepted: true, kind: "turn" });
    await waitFor(() => testEnv.state.interactions.findPending(groupKey) !== undefined);

    const answered = currentGateway().accept(
      inbound({
        eventId: "evt_group_answer",
        chatType: "group",
        trigger: { kind: "direct" },
        blocks: [{ kind: "text", text: "是" }],
      }),
    );

    expect(answered).toMatchObject({ accepted: true, kind: "interaction", answered: true });
    await currentGateway().drain();

    const outsider = currentGateway().accept(
      inbound({
        eventId: "evt_group_flow_outsider",
        chatId: "oc_other_group",
        chatType: "group",
        trigger: { kind: "mention" },
        blocks: [{ kind: "text", text: "confirm-flow" }],
      }),
    );

    expect(outsider).toMatchObject({ accepted: false, reason: "group_not_allowed" });
    expect(GROUP_ID).not.toBe("oc_other_group");
  });

  it("重复事件返回 duplicate 且不会二次结算", async () => {
    const testEnv = await setup();
    startFlow("confirm-flow", "evt_dup_1");

    await waitFor(() => pendingOf() !== undefined);

    const answer = inbound({
      eventId: "evt_dup_answer",
      blocks: [{ kind: "text", text: "是" }],
    });

    expect(currentGateway().accept(answer)).toMatchObject({ kind: "interaction", answered: true });
    await currentGateway().drain();

    const settledAt = testEnv.state.interactions.listByTarget(DIRECT_KEY)[0]?.settledAt;
    expect(currentGateway().accept(answer)).toMatchObject({ accepted: false, reason: "duplicate" });

    const records = testEnv.state.interactions.listByTarget(DIRECT_KEY);
    expect(records).toHaveLength(1);
    expect(records[0]?.settledAt).toBe(settledAt);
    expect(await readInteractionEvidence(testEnv)).toHaveLength(1);
  });

  it("扩展的 notify 提示能到达聊天", async () => {
    await setup();
    startFlow("notify-flow", "evt_notify_1");
    await currentGateway().drain();

    expect(notices().at(-1)).toContain("这是一条运行时提示");
    expect(notices().at(-1)).toContain("warning");
  });
});
