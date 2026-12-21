import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { COMMAND_SPECS } from "../../src/core/contracts/commands.ts";
import {
  chatKeyOfTargetKey,
  deliveryChatKey,
  deliveryTargetKey,
} from "../../src/core/contracts/target.ts";
import { renderTextBlock } from "../../src/core/delivery/reply-render.ts";
import type { GatewayEvent } from "../../src/core/gateway/events.ts";
import type { Gateway } from "../../src/core/gateway/gateway.ts";
import { inbound } from "./fixtures.ts";
import {
  ADMIN_ID,
  createGateway,
  createGatewayTestEnv,
  disposeGatewayTestEnv,
  type GatewayTestEnv,
  readEvidence,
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

interface SetupOptions {
  allow?: string[];
  delayMs?: number;
}

async function setup(options: SetupOptions = {}): Promise<GatewayTestEnv> {
  env = await createGatewayTestEnv({ delayMs: options.delayMs ?? 0 });
  const bot = env.bots[0];

  if (bot === undefined) {
    throw new Error("测试环境缺少 Bot");
  }

  const patched = {
    ...bot,
    access: {
      ...bot.access,
      commands: { allow: options.allow ?? ["*"] },
    },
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

function command(text: string, eventId = "evt_cmd"): ReturnType<typeof inbound> {
  return inbound({
    eventId,
    trigger: { kind: "command", command: text.split(/\s+/)[0] ?? text },
    blocks: [{ kind: "text", text }],
  });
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

function turnText(turnId: string): string {
  return replyTextOf(events, turnId);
}

describe("控制命令", () => {
  it("/help 直接回复命令列表，不调用模型", async () => {
    const testEnv = await setup();
    const accepted = currentGateway().accept(command("/help", "evt_help"));

    expect(accepted.accepted).toBe(true);
    await currentGateway().drain();

    if (!accepted.accepted) {
      throw new Error("命令未被接受");
    }

    expect(turnText(accepted.turnId)).toContain("/status");
    expect(turnText(accepted.turnId)).toContain("/preset [id]");
    expect(turnText(accepted.turnId)).toContain("别名 /persona");
    expect(turnText(accepted.turnId)).toContain("/model [provider/id|default]");
    expect(turnText(accepted.turnId)).toContain("/history [1-30]");
    expect(testEnv.state.turns.find(accepted.turnId)?.state).toBe("succeeded");
    expect(await readEvidence(testEnv)).toEqual([]);
  });

  it("/help 按命令清单渲染，条目与顺序稳定", async () => {
    await setup();
    const accepted = currentGateway().accept(command("/help", "evt_help_order"));
    await currentGateway().drain();

    if (!accepted.accepted) {
      throw new Error("命令未被接受");
    }

    const lines = turnText(accepted.turnId).split("\n");
    expect(lines[0]).toBe("可用命令");

    const entries = lines.slice(1, 1 + COMMAND_SPECS.length);
    expect(entries).toHaveLength(COMMAND_SPECS.length);
    expect(entries.map((line) => line.split(/[ *]/).filter((part) => part !== "")[0])).toEqual(
      COMMAND_SPECS.map((spec) => spec.name),
    );
    expect(turnText(accepted.turnId)).toContain("/history [1-30]  查看会话最近消息");
    expect(turnText(accepted.turnId)).toContain("/preset [id]  查看或切换默认人格（仅管理员）");
    expect(turnText(accepted.turnId)).toContain("别名 /persona");
  });

  it("/status 直接回复会话与上下文信息，不调用模型", async () => {
    const testEnv = await setup();
    const accepted = currentGateway().accept(command("/status", "evt_status"));
    await currentGateway().drain();

    if (!accepted.accepted) {
      throw new Error("命令未被接受");
    }

    const text = turnText(accepted.turnId);
    expect(text).toContain("Bot：support-bot");
    expect(text).toContain("上下文窗口：未加载");
    expect(text).not.toContain("队列：");
    expect(text).not.toContain("来源：");
    expect(await readEvidence(testEnv)).toEqual([]);
  });

  it("已有会话时 /status 给出上下文占用", async () => {
    await setup();
    currentGateway().accept(inbound({ eventId: "evt_status_session" }));
    await currentGateway().drain();

    const accepted = currentGateway().accept(command("/status", "evt_status_loaded"));
    await currentGateway().drain();

    if (!accepted.accepted) {
      throw new Error("命令未被接受");
    }

    const text = turnText(accepted.turnId);
    expect(text).toContain("会话：已加载");
    expect(text).toMatch(/上下文窗口：/);
  });

  it("未知命令回复提示且不调用模型", async () => {
    const testEnv = await setup();
    const accepted = currentGateway().accept(command("/unknown", "evt_unknown"));
    await currentGateway().drain();

    if (!accepted.accepted) {
      throw new Error("命令未被接受");
    }

    expect(turnText(accepted.turnId)).toContain("未知命令");
    expect(await readEvidence(testEnv)).toEqual([]);
  });

  it("未授权命令回复命令未授权", async () => {
    const testEnv = await setup({ allow: ["/status"] });
    const accepted = currentGateway().accept(command("/help", "evt_denied"));
    await currentGateway().drain();

    if (!accepted.accepted) {
      throw new Error("命令未被接受");
    }

    expect(turnText(accepted.turnId)).toContain("命令未授权");
    expect(await readEvidence(testEnv)).toEqual([]);
  });

  it("管理员可以使用未列入白名单的命令", async () => {
    await setup({ allow: [] });
    currentGateway();
    const adminId = env?.bots[0]?.access.admins[0];

    if (adminId === undefined) {
      throw new Error("测试环境缺少管理员");
    }

    const accepted = currentGateway().accept(
      inbound({
        eventId: "evt_admin_cmd",
        senderId: adminId,
        trigger: { kind: "command", command: "/help" },
        blocks: [{ kind: "text", text: "/help" }],
      }),
    );
    await currentGateway().drain();

    if (!accepted.accepted) {
      throw new Error("命令未被接受");
    }

    expect(turnText(accepted.turnId)).toContain("可用命令");
    expect(turnText(accepted.turnId)).not.toContain(adminId);
  });

  it("群聊命令需要经渠道确认的 @ 来源", async () => {
    const testEnv = await setup();
    const rejected = currentGateway().accept(
      inbound({
        eventId: "evt_group_cmd",
        chatType: "group",
        trigger: { kind: "command", command: "/status" },
        blocks: [{ kind: "text", text: "/status" }],
      }),
    );

    expect(rejected).toMatchObject({ accepted: false, reason: "mention_required" });

    const accepted = currentGateway().accept(
      inbound({
        eventId: "evt_group_cmd_mention",
        chatType: "group",
        trigger: { kind: "command", command: "/status", via: "mention" },
        blocks: [{ kind: "text", text: "/status" }],
      }),
    );

    expect(accepted.accepted).toBe(true);
    await currentGateway().drain();

    if (!accepted.accepted) {
      throw new Error("命令未被接受");
    }

    // 群聊 @ 的命令由网关执行，不交给模型。
    expect(turnText(accepted.turnId)).toContain("Bot：support-bot");
    expect(await readEvidence(testEnv)).toEqual([]);
  });

  it("重复的命令事件不会重复执行", async () => {
    await setup();
    const message = command("/help", "evt_dup_cmd");

    expect(currentGateway().accept(message).accepted).toBe(true);
    expect(currentGateway().accept(message)).toMatchObject({
      accepted: false,
      reason: "duplicate",
    });
  });
});

describe("/new", () => {
  it("解除绑定并保留旧会话文件，下一条消息新建会话", async () => {
    const testEnv = await setup();
    const targetKey = deliveryTargetKey(inbound().target);

    const first = currentGateway().accept(
      inbound({ eventId: "evt_new_1", blocks: [{ kind: "text", text: "第一条" }] }),
    );
    await currentGateway().drain();

    if (!first.accepted) {
      throw new Error("消息未被接受");
    }

    const binding = testEnv.state.bindings.require(targetKey);
    const oldSessionFile = binding.sessionFile;
    const handle = currentGateway().session(targetKey);

    if (handle === undefined) {
      throw new Error("会话未加载");
    }

    handle.session.sessionManager.appendMessage({
      role: "user",
      content: [{ type: "text", text: "旧会话内容" }],
      timestamp: Date.now(),
    });
    const oldContent = await readFile(oldSessionFile, "utf8");

    const newCommand = currentGateway().accept(command("/new", "evt_new_cmd"));
    await currentGateway().drain();

    if (!newCommand.accepted) {
      throw new Error("命令未被接受");
    }

    expect(turnText(newCommand.turnId)).toContain("已解除当前会话绑定");
    expect(turnText(newCommand.turnId)).toContain("工作区保持不变");
    expect(testEnv.state.bindings.findByTargetKey(targetKey)).toBeUndefined();
    expect(await readFile(oldSessionFile, "utf8")).toBe(oldContent);

    const second = currentGateway().accept(
      inbound({ eventId: "evt_new_2", blocks: [{ kind: "text", text: "第二条" }] }),
    );
    await currentGateway().drain();

    if (!second.accepted) {
      throw new Error("消息未被接受");
    }

    const rebound = testEnv.state.bindings.require(targetKey);
    expect(rebound.sessionFile).not.toBe(oldSessionFile);
  });

  it("忙碌时 /new 在已有任务结束后再执行", async () => {
    const testEnv = await setup({ delayMs: 200 });

    const running = currentGateway().accept(
      inbound({ eventId: "evt_busy_new", blocks: [{ kind: "text", text: "长任务" }] }),
    );

    if (!running.accepted) {
      throw new Error("消息未被接受");
    }

    await waitFor(() => testEnv.state.turns.find(running.turnId)?.state === "running");

    const newCommand = currentGateway().accept(command("/new", "evt_busy_new_cmd"));

    if (!newCommand.accepted) {
      throw new Error("命令未被接受");
    }

    await currentGateway().drain();

    // 命令排在已有任务边界执行：先结束长任务，再处理 /new。
    const finishedIndex = events.findIndex(
      (event) => event.type === "turn_finished" && event.turnId === running.turnId,
    );
    const startedIndex = events.findIndex(
      (event) => event.type === "turn_started" && event.turnId === newCommand.turnId,
    );

    expect(finishedIndex).toBeGreaterThanOrEqual(0);
    expect(startedIndex).toBeGreaterThan(finishedIndex);
  });
});

describe("/stop 与 /steer", () => {
  it("/stop 立即中止正在执行的任务，不排队等待", async () => {
    const testEnv = await setup({ delayMs: 4000 });

    const running = currentGateway().accept(
      inbound({ eventId: "evt_stop_target", blocks: [{ kind: "text", text: "长任务" }] }),
    );

    if (!running.accepted) {
      throw new Error("消息未被接受");
    }

    await waitFor(() => testEnv.state.turns.find(running.turnId)?.state === "running");

    const stop = currentGateway().accept(command("/stop", "evt_stop"));
    expect(stop.accepted).toBe(true);

    await waitFor(() => notices().length > 0);
    expect(notices().at(-1)).toContain("已停止当前回答");

    await currentGateway().drain();
    expect(["cancelled", "failed"]).toContain(
      testEnv.state.turns.find(running.turnId)?.state ?? "unknown",
    );
  });

  it("/stop 只取消目标回合，不影响下一条消息", async () => {
    const testEnv = await setup({ delayMs: 1500 });
    const targetKey = deliveryTargetKey(inbound().target);

    const first = currentGateway().accept(
      inbound({ eventId: "evt_stop_precise_1", blocks: [{ kind: "text", text: "长任务" }] }),
    );

    if (!first.accepted) {
      throw new Error("消息未被接受");
    }

    await waitFor(
      () =>
        testEnv.state.turns.find(first.turnId)?.state === "running" &&
        currentGateway().session(targetKey) !== undefined,
    );

    currentGateway().accept(command("/stop", "evt_stop_precise"));
    await waitFor(() => notices().length > 0);
    await currentGateway().drain();

    const second = currentGateway().accept(
      inbound({ eventId: "evt_stop_precise_2", blocks: [{ kind: "text", text: "下一条" }] }),
    );

    if (!second.accepted) {
      throw new Error("消息未被接受");
    }

    await currentGateway().drain();

    expect(testEnv.state.turns.find(second.turnId)?.state).toBe("succeeded");
  });

  it("/steer 空闲时提示直接发送消息", async () => {
    await setup();
    const steer = currentGateway().accept(command("/steer 换个思路", "evt_steer_idle"));
    await currentGateway().drain();

    expect(steer.accepted).toBe(true);
    expect(notices().at(-1)).toContain("请直接发送这条消息");
  });

  it("/steer 缺少文字时给出用法", async () => {
    await setup();
    currentGateway().accept(command("/steer", "evt_steer_usage"));
    await currentGateway().drain();

    expect(notices().at(-1)).toContain("用法：/steer");
  });
});

describe("/compact", () => {
  it("已有空闲会话时由 Pi 判断可压缩的内容", async () => {
    const testEnv = await setup();
    currentGateway().accept(inbound({ eventId: "evt_compact_context" }));
    await currentGateway().drain();
    const accepted = currentGateway().accept(command("/compact", "evt_compact_existing"));
    await currentGateway().drain();

    if (!accepted.accepted) {
      throw new Error("命令未被接受");
    }

    expect(testEnv.state.turns.find(accepted.turnId)?.error).toContain("Nothing to compact");
    expect(await readEvidence(testEnv)).toHaveLength(1);
  });

  it("没有会话时提示无法压缩", async () => {
    const testEnv = await setup();
    const accepted = currentGateway().accept(command("/compact", "evt_compact_empty"));
    await currentGateway().drain();

    if (!accepted.accepted) {
      throw new Error("命令未被接受");
    }

    expect(turnText(accepted.turnId)).toContain("没有已建立的会话");
    expect(await readEvidence(testEnv)).toEqual([]);
  });
});

describe("/workspace", () => {
  async function makeWorkspace(name: string): Promise<string> {
    if (env === undefined) {
      throw new Error("测试环境未创建");
    }

    const path = join(env.root, name);
    await mkdir(path, { recursive: true });

    return path;
  }

  function adminCommand(text: string, eventId: string): ReturnType<typeof inbound> {
    return inbound({
      eventId,
      senderId: ADMIN_ID,
      trigger: { kind: "command", command: text.split(/\s+/)[0] ?? text },
      blocks: [{ kind: "text", text }],
    });
  }

  it("不带参数显示生效工作区与用法", async () => {
    const testEnv = await setup();

    currentGateway().accept(command("/workspace", "evt_ws_show"));
    await currentGateway().drain();

    const text = notices().at(-1) ?? "";

    expect(text).toContain(`当前工作区：${testEnv.workspace}`);
    expect(text).not.toContain("来源：");
    expect(text).toContain("用法：/workspace");
    // 输出必须使用真实换行，不能把转义符当正文打印。
    expect(text).not.toContain("\\n");
  });

  it("非管理员不能切换工作区", async () => {
    const testEnv = await setup();
    const target = await makeWorkspace("ws-denied");

    currentGateway().accept(command(`/workspace ${target}`, "evt_ws_denied"));
    await currentGateway().drain();

    expect(notices().at(-1)).toContain("只有管理员可以切换工作区");
    expect(testEnv.state.workspaces.list()).toEqual([]);
  });

  it("拒绝相对路径与不存在的目录", async () => {
    const testEnv = await setup();

    currentGateway().accept(adminCommand("/workspace relative/path", "evt_ws_relative"));
    await currentGateway().drain();

    expect(notices().at(-1)).toContain("工作区必须是绝对路径或 ~/ 开头的路径");

    const missing = join(testEnv.root, "missing-workspace");

    currentGateway().accept(adminCommand(`/workspace ${missing}`, "evt_ws_missing"));
    await currentGateway().drain();

    expect(notices().at(-1)).toContain(`工作区必须是已存在的目录：${missing}`);
  });

  it("管理员切换后下一条消息在原会话文件上使用新目录", async () => {
    const testEnv = await setup();
    const targetKey = deliveryTargetKey(inbound().target);

    currentGateway().accept(inbound({ eventId: "evt_ws_first" }));
    await currentGateway().drain();

    const binding = testEnv.state.bindings.require(targetKey);
    const firstHandle = currentGateway().session(targetKey);

    if (firstHandle === undefined) {
      throw new Error("会话未加载");
    }

    expect(firstHandle.session.sessionManager.getCwd()).toBe(testEnv.workspace);

    const other = await makeWorkspace("ws-switch");

    currentGateway().accept(adminCommand(`/workspace ${other}`, "evt_ws_switch"));
    await currentGateway().drain();

    expect(notices().at(-1)).toContain(`已切换工作区：${other}`);
    expect(testEnv.state.workspaces.findByChatKey(chatKeyOfTargetKey(targetKey))?.workspace).toBe(
      other,
    );

    currentGateway().accept(inbound({ eventId: "evt_ws_second" }));
    await currentGateway().drain();

    const reopened = currentGateway().session(targetKey);

    if (reopened === undefined) {
      throw new Error("会话未加载");
    }

    expect(reopened.sessionFile).toBe(binding.sessionFile);
    expect(reopened.session.sessionManager.getCwd()).toBe(other);
  });

  it("/workspace default 删除覆盖并回到 Bot 默认目录", async () => {
    const testEnv = await setup();
    const targetKey = deliveryTargetKey(inbound().target);
    const other = await makeWorkspace("ws-default");

    currentGateway().accept(inbound({ eventId: "evt_ws_default_first" }));
    await currentGateway().drain();

    currentGateway().accept(adminCommand(`/workspace ${other}`, "evt_ws_default_set"));
    await currentGateway().drain();

    currentGateway().accept(adminCommand("/workspace default", "evt_ws_default_clear"));
    await currentGateway().drain();

    expect(notices().at(-1)).toContain("已恢复 Bot 默认工作区");
    expect(testEnv.state.workspaces.findByChatKey(chatKeyOfTargetKey(targetKey))).toBeUndefined();

    currentGateway().accept(inbound({ eventId: "evt_ws_default_second" }));
    await currentGateway().drain();

    const reopened = currentGateway().session(targetKey);

    if (reopened === undefined) {
      throw new Error("会话未加载");
    }

    expect(reopened.session.sessionManager.getCwd()).toBe(testEnv.workspace);
  });

  it("/status 显示聊天工作区，/new 保留工作区记录", async () => {
    const testEnv = await setup();
    const targetKey = deliveryTargetKey(inbound().target);
    const other = await makeWorkspace("ws-status");

    currentGateway().accept(adminCommand(`/workspace ${other}`, "evt_ws_status_set"));
    await currentGateway().drain();

    const status = currentGateway().accept(command("/status", "evt_ws_status"));
    await currentGateway().drain();

    if (!status.accepted) {
      throw new Error("命令未被接受");
    }

    expect(turnText(status.turnId)).toContain(`工作区：${other}`);
    expect(turnText(status.turnId)).not.toContain("来源：");

    currentGateway().accept(command("/new", "evt_ws_status_new"));
    await currentGateway().drain();

    expect(testEnv.state.workspaces.findByChatKey(chatKeyOfTargetKey(targetKey))?.workspace).toBe(
      other,
    );
  });

  it("群内各话题共享聊天工作区，/workspace default 显式清除", async () => {
    const testEnv = await setup();
    const other = await makeWorkspace("ws-chat-shared");
    const sharedChatKey = deliveryChatKey(inbound({ chatType: "group", threadId: "omt_a" }).target);

    currentGateway().accept(
      inbound({
        eventId: "evt_ws_shared_set",
        chatType: "group",
        threadId: "omt_a",
        senderId: ADMIN_ID,
        trigger: { kind: "command", command: "/workspace", via: "mention" },
        blocks: [{ kind: "text", text: `/workspace ${other}` }],
      }),
    );
    await currentGateway().drain();

    expect(notices().at(-1)).toContain(`已切换工作区：${other}`);
    expect(testEnv.state.workspaces.findByChatKey(sharedChatKey)?.workspace).toBe(other);

    const status = currentGateway().accept(
      inbound({
        eventId: "evt_ws_shared_status",
        chatType: "group",
        threadId: "omt_b",
        trigger: { kind: "command", command: "/status", via: "mention" },
        blocks: [{ kind: "text", text: "/status" }],
      }),
    );
    await currentGateway().drain();

    if (!status.accepted) {
      throw new Error("命令未被接受");
    }

    expect(turnText(status.turnId)).toContain(`工作区：${other}`);
    expect(turnText(status.turnId)).not.toContain("来源：");

    currentGateway().accept(
      inbound({
        eventId: "evt_ws_shared_clear",
        chatType: "group",
        threadId: "omt_b",
        senderId: ADMIN_ID,
        trigger: { kind: "command", command: "/workspace", via: "mention" },
        blocks: [{ kind: "text", text: "/workspace default" }],
      }),
    );
    await currentGateway().drain();

    expect(testEnv.state.workspaces.findByChatKey(sharedChatKey)).toBeUndefined();

    const after = currentGateway().accept(
      inbound({
        eventId: "evt_ws_shared_status_after",
        chatType: "group",
        threadId: "omt_a",
        trigger: { kind: "command", command: "/status", via: "mention" },
        blocks: [{ kind: "text", text: "/status" }],
      }),
    );
    await currentGateway().drain();

    if (!after.accepted) {
      throw new Error("命令未被接受");
    }

    expect(turnText(after.turnId)).toContain(`工作区：${testEnv.workspace}`);
    expect(turnText(after.turnId)).not.toContain("来源：");
  });

  it("会话忙碌时拒绝切换", async () => {
    const testEnv = await setup({ delayMs: 1500 });
    const other = await makeWorkspace("ws-busy");
    const running = currentGateway().accept(inbound({ eventId: "evt_ws_busy" }));

    if (!running.accepted) {
      throw new Error("消息未被接受");
    }

    await waitFor(() => testEnv.state.turns.find(running.turnId)?.state === "running");

    currentGateway().accept(adminCommand(`/workspace ${other}`, "evt_ws_busy_cmd"));
    await waitFor(() => notices().length > 0);

    expect(notices().at(-1)).toContain("暂时无法切换工作区");

    await currentGateway().drain();
  });
});

describe("/init", () => {
  async function makeDirectory(name: string): Promise<string> {
    if (env === undefined) {
      throw new Error("测试环境未创建");
    }

    const path = join(env.root, name);
    await mkdir(path, { recursive: true });

    return path;
  }

  function adminInit(text: string, eventId: string): ReturnType<typeof inbound> {
    return inbound({
      eventId,
      senderId: ADMIN_ID,
      trigger: { kind: "command", command: "/init" },
      blocks: [{ kind: "text", text }],
    });
  }

  it("缺少描述时提示用法，不创建文件", async () => {
    const testEnv = await setup();
    const accepted = currentGateway().accept(adminInit("/init", "evt_init_empty"));
    await currentGateway().drain();

    expect(accepted.accepted).toBe(true);
    expect(notices().at(-1)).toContain("用法：/init <工作区描述>");
    await expect(stat(join(testEnv.workspace, "AGENTS.md"))).rejects.toMatchObject({
      code: "ENOENT",
    });
  });

  it("非管理员被拒绝，即使命令白名单允许", async () => {
    const testEnv = await setup();
    const accepted = currentGateway().accept(
      inbound({
        eventId: "evt_init_denied",
        trigger: { kind: "command", command: "/init" },
        blocks: [{ kind: "text", text: "/init 项目说明" }],
      }),
    );
    await currentGateway().drain();

    expect(accepted.accepted).toBe(true);
    expect(notices().at(-1)).toContain("只有管理员可以生成 AGENTS.md");
    await expect(stat(join(testEnv.workspace, "AGENTS.md"))).rejects.toMatchObject({
      code: "ENOENT",
    });
  });

  it("工作区目录不存在时提示", async () => {
    const testEnv = await setup();
    const missing = join(testEnv.root, "missing-init-workspace");
    const chatKey = deliveryChatKey(inbound().target);
    testEnv.state.workspaces.upsert(chatKey, missing);

    currentGateway().accept(adminInit("/init 项目说明", "evt_init_missing"));
    await currentGateway().drain();

    expect(notices().at(-1)).toContain(`工作区必须是已存在的目录：${missing}`);
  });

  it("文件已存在时提示且不覆盖", async () => {
    const testEnv = await setup();
    const filePath = join(testEnv.workspace, "AGENTS.md");
    await writeFile(filePath, "已有内容\n", "utf8");

    currentGateway().accept(adminInit("/init 新说明", "evt_init_exists"));
    await currentGateway().drain();

    expect(notices().at(-1)).toContain("文件已存在");
    expect(await readFile(filePath, "utf8")).toBe("已有内容\n");
  });

  it("写入聊天工作区并释放当前话题句柄", async () => {
    const testEnv = await setup();
    const custom = await makeDirectory("init-workspace");
    const chatKey = deliveryChatKey(inbound().target);
    const targetKey = deliveryTargetKey(inbound().target);
    testEnv.state.workspaces.upsert(chatKey, custom);

    currentGateway().accept(inbound({ eventId: "evt_init_session" }));
    await currentGateway().drain();
    expect(currentGateway().session(targetKey)).toBeDefined();

    const accepted = currentGateway().accept(adminInit("/init 支持构建项目", "evt_init_ok"));
    expect(accepted).toMatchObject({ accepted: true, immediate: true });
    await currentGateway().drain();

    expect(notices().at(-1)).toContain("已生成工作区文件");

    const content = await readFile(join(custom, "AGENTS.md"), "utf8");
    expect(content.startsWith("# ")).toBe(true);
    expect(content).toContain("支持构建项目");
    expect(currentGateway().session(targetKey)).toBeUndefined();
    expect(testEnv.state.bindings.findByTargetKey(targetKey)).toBeDefined();
  });

  it("属于立即命令，当前话题忙碌时拒绝", async () => {
    const testEnv = await setup({ delayMs: 1000 });
    const running = currentGateway().accept(inbound({ eventId: "evt_init_busy_msg" }));

    if (!running.accepted) {
      throw new Error("消息未被接受");
    }

    await waitFor(() => testEnv.state.turns.find(running.turnId)?.state === "running");

    const accepted = currentGateway().accept(adminInit("/init 忙碌说明", "evt_init_busy"));
    expect(accepted).toMatchObject({ accepted: true, immediate: true });
    await waitFor(() => notices().length > 0);

    expect(notices().at(-1)).toContain("当前会话正在执行或队列中有消息");
    await expect(stat(join(testEnv.workspace, "AGENTS.md"))).rejects.toMatchObject({
      code: "ENOENT",
    });
    await currentGateway().drain();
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
