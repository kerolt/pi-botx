import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ResolvedCredentials } from "../../src/core/config/credentials.ts";
import type { PiImConfig } from "../../src/core/config/schema.ts";
import type {
  ChannelAdapter,
  ChannelAdapterFactory,
  ChannelNoticeClient,
  DeliveryReceipt,
  DeliveryTarget,
  LifecycleNotice,
} from "../../src/core/contracts/index.ts";
import { deliveryTargetKey } from "../../src/core/contracts/target.ts";
import type { Bot } from "../../src/core/domain/bot.ts";
import {
  LifecycleNoticeService,
  resolveLifecycleTargets,
  writeGracefulStopMarker,
} from "../../src/core/lifecycle/index.ts";
import { StateStore } from "../../src/core/state/store.ts";

let root: string;
let state: StateStore;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "pimo-lifecycle-service-"));
  state = StateStore.open({ path: join(root, "state.db") });
});

afterEach(async () => {
  state.close();
  await rm(root, { recursive: true, force: true });
});

function makeBot(overrides: Partial<Bot> = {}): Bot {
  return {
    id: "support-bot",
    name: "支持助手",
    channel: "feishu",
    credentialRef: "feishu-support",
    personaId: "support-engineer",
    workspace: "/tmp/workspace",
    access: {
      admins: ["ou_admin"],
      directUsers: ["ou_user"],
      groups: ["oc_group"],
      commands: { allow: ["*"] },
      groupTrigger: { requireMention: true, respondToBots: false },
    },
    busyStrategy: "queue",
    enabled: true,
    ...overrides,
  };
}

function makeConfig(overrides: Partial<PiImConfig> = {}): PiImConfig {
  return {
    schemaVersion: 1,
    runtime: {
      maxConcurrentTurns: 4,
      lifecycle: { notifyOnExit: true, notifyOnStart: true, cooldownSeconds: 300 },
    },
    bots: [makeBot()],
    ...overrides,
  };
}

const DEFAULT_CREDENTIALS: ResolvedCredentials = {
  "feishu-support": { appId: "app_1", appSecret: "sec_1" },
  "slack-support": { token: "xoxb" },
};

function recordInbound(
  target: DeliveryTarget,
  conversationType: "direct" | "group" | "topic",
  eventId: string,
): void {
  state.inboundEvents.insert({
    botId: target.botId,
    eventId,
    targetKey: deliveryTargetKey(target),
    receivedAt: "2026-12-26T03:00:00.000Z",
    conversationType,
  });
}

function createFakeFactory(
  channel: string,
  options: {
    noticeClient?: () => ChannelNoticeClient;
  } = {},
): ChannelAdapterFactory {
  return {
    channel,
    create: () => ({}) as ChannelAdapter,
    ...(options.noticeClient === undefined ? {} : { createNoticeClient: options.noticeClient }),
  };
}

describe("私聊目标解析", () => {
  it("仅返回启用 Bot 的私聊，排除群聊、话题、停用 Bot 与无凭据 Bot", () => {
    const direct1: DeliveryTarget = {
      botId: "support-bot",
      channel: "feishu",
      tenantOrDomain: "tenant-1",
      chatId: "oc_dm_1",
    };
    const direct2: DeliveryTarget = {
      botId: "support-bot",
      channel: "feishu",
      tenantOrDomain: "tenant-1",
      chatId: "oc_dm_2",
    };
    const groupTarget: DeliveryTarget = {
      botId: "support-bot",
      channel: "feishu",
      tenantOrDomain: "tenant-1",
      chatId: "oc_group_1",
    };
    const topicTarget: DeliveryTarget = {
      botId: "support-bot",
      channel: "feishu",
      tenantOrDomain: "tenant-1",
      chatId: "oc_group_1",
      threadId: "omt_1",
    };
    const disabledTarget: DeliveryTarget = {
      botId: "disabled-bot",
      channel: "feishu",
      tenantOrDomain: "tenant-1",
      chatId: "oc_dm_disabled",
    };

    recordInbound(direct1, "direct", "evt-1");
    recordInbound(direct1, "direct", "evt-2");
    recordInbound(direct2, "direct", "evt-3");
    recordInbound(groupTarget, "group", "evt-4");
    recordInbound(topicTarget, "topic", "evt-5");
    recordInbound(disabledTarget, "direct", "evt-6");

    const targets = resolveLifecycleTargets({
      bots: [makeBot(), makeBot({ id: "disabled-bot", enabled: false })],
      credentials: DEFAULT_CREDENTIALS,
      state,
    });

    expect(targets).toEqual([direct1, direct2]);
  });
});

describe("LifecycleNoticeService", () => {
  const directTarget: DeliveryTarget = {
    botId: "support-bot",
    channel: "feishu",
    tenantOrDomain: "tenant-1",
    chatId: "oc_dm_1",
  };

  it("正常退出与启动恢复走同一套渠道提示接口并调用 close()", async () => {
    recordInbound(directTarget, "direct", "evt-dm-1");

    const sent: Array<{ target: DeliveryTarget; notice: LifecycleNotice }> = [];
    let closedCount = 0;

    const registry = new Map<string, ChannelAdapterFactory>([
      [
        "feishu",
        createFakeFactory("feishu", {
          noticeClient: () => ({
            send: async (target, notice): Promise<DeliveryReceipt> => {
              sent.push({ target, notice });
              return {
                id: "r-1",
                target,
                status: "delivered",
                platformMessageId: `om_${sent.length}`,
                createdAt: "2026-12-26T04:00:00.000Z",
              };
            },
            close: async () => {
              closedCount += 1;
            },
          }),
        }),
      ],
    ]);

    await writeGracefulStopMarker(root, {
      invocationId: "inv-1",
      pid: 100,
      signal: "SIGTERM",
      stoppedAt: "2026-12-26T04:00:00.000Z",
    });

    const service = new LifecycleNoticeService({
      config: makeConfig(),
      credentials: DEFAULT_CREDENTIALS,
      state,
      registry,
      dataDir: root,
      now: () => new Date("2026-12-26T04:00:01.000Z"),
    });

    const exitReport = await service.notifyExit({
      serviceResult: "success",
      exitCode: "exited",
      exitStatus: "0",
      invocationId: "inv-1",
    });

    expect(exitReport.event.reason).toBe("graceful_stop");
    expect(exitReport.event.decision).toBe("sent");
    expect(exitReport.event.deliveredCount).toBe(1);
    expect(closedCount).toBe(1);

    const startReport = await service.notifyStart({ invocationId: "inv-2" });

    expect(startReport.event.reason).toBe("normal_restart");
    expect(startReport.event.decision).toBe("sent");
    expect(closedCount).toBe(2);
    expect(sent).toHaveLength(2);
    expect(sent[0]?.notice.kind).toBe("exit");
    expect(sent[1]?.notice.kind).toBe("start");
    expect(sent[1]?.notice.lines.join("\n")).toContain("正常重启");
  });

  it("关闭退出开关时只记录事件不发送，启动提示仍可识别上次异常原因", async () => {
    recordInbound(directTarget, "direct", "evt-dm-1");

    const sent: LifecycleNotice[] = [];
    const registry = new Map<string, ChannelAdapterFactory>([
      [
        "feishu",
        createFakeFactory("feishu", {
          noticeClient: () => ({
            send: async (target, notice) => {
              sent.push(notice);
              return {
                id: "r-1",
                target,
                status: "delivered",
                platformMessageId: "om_1",
                createdAt: "2026-12-26T04:00:00.000Z",
              };
            },
          }),
        }),
      ],
    ]);

    const service = new LifecycleNoticeService({
      config: makeConfig({
        runtime: {
          maxConcurrentTurns: 4,
          lifecycle: { notifyOnExit: false, notifyOnStart: true, cooldownSeconds: 300 },
        },
      }),
      credentials: DEFAULT_CREDENTIALS,
      state,
      registry,
      dataDir: root,
      now: () => new Date("2026-12-26T04:00:00.000Z"),
    });

    const exitReport = await service.notifyExit({
      serviceResult: "oom-kill",
      invocationId: "inv-oom",
    });
    expect(exitReport.event.decision).toBe("disabled");
    expect(sent).toHaveLength(0);

    const startReport = await service.notifyStart({ invocationId: "inv-next" });
    expect(startReport.event.decision).toBe("sent");
    expect(startReport.event.reason).toBe("abnormal_recovery");
    expect(sent).toHaveLength(1);
    expect(sent[0]?.lines.join("\n")).toContain("OOM");
  });

  it("实例幂等与离线态去重抑制启动崩溃循环刷屏", async () => {
    recordInbound(directTarget, "direct", "evt-dm-1");

    let sendCalls = 0;
    const registry = new Map<string, ChannelAdapterFactory>([
      [
        "feishu",
        createFakeFactory("feishu", {
          noticeClient: () => ({
            send: async (target) => {
              sendCalls += 1;
              return {
                id: `r-${sendCalls}`,
                target,
                status: "delivered",
                platformMessageId: `om_${sendCalls}`,
                createdAt: "2026-12-26T04:00:00.000Z",
              };
            },
          }),
        }),
      ],
    ]);

    let clock = Date.parse("2026-12-26T04:00:00.000Z");
    const service = new LifecycleNoticeService({
      config: makeConfig(),
      credentials: DEFAULT_CREDENTIALS,
      state,
      registry,
      dataDir: root,
      now: () => new Date(clock),
    });

    // 首次异常退出：正常发送。
    const first = await service.notifyExit({
      serviceResult: "exit-code",
      exitStatus: "1",
      invocationId: "inv-1",
    });
    expect(first.event.decision).toBe("sent");
    expect(sendCalls).toBe(1);

    // 同一 invocation 重复调用：实例幂等跳过。
    const dupInvocation = await service.notifyExit({
      serviceResult: "exit-code",
      exitStatus: "1",
      invocationId: "inv-1",
    });
    expect(dupInvocation.event.decision).toBe("suppressed_duplicate");
    expect(sendCalls).toBe(1);

    // 5 秒后再次启动崩溃（未发生 start）：离线态去重抑制。
    clock += 5_000;
    const crashLoop = await service.notifyExit({
      serviceResult: "exit-code",
      exitStatus: "1",
      invocationId: "inv-2",
    });
    expect(crashLoop.event.decision).toBe("suppressed_duplicate");
    expect(sendCalls).toBe(1);
  });

  it("异常高频震荡命中冷却，正常手工重启不受冷却阻塞", async () => {
    recordInbound(directTarget, "direct", "evt-dm-1");

    let sendCalls = 0;
    const registry = new Map<string, ChannelAdapterFactory>([
      [
        "feishu",
        createFakeFactory("feishu", {
          noticeClient: () => ({
            send: async (target) => {
              sendCalls += 1;
              return {
                id: `r-${sendCalls}`,
                target,
                status: "delivered",
                platformMessageId: `om_${sendCalls}`,
                createdAt: "2026-12-26T04:00:00.000Z",
              };
            },
          }),
        }),
      ],
    ]);

    let clock = Date.parse("2026-12-26T04:00:00.000Z");
    const service = new LifecycleNoticeService({
      config: makeConfig(),
      credentials: DEFAULT_CREDENTIALS,
      state,
      registry,
      dataDir: root,
      now: () => new Date(clock),
    });

    // 第 1 次异常退出 + 恢复：均发送。
    expect(
      (
        await service.notifyExit({
          serviceResult: "exit-code",
          exitStatus: "1",
          invocationId: "i1",
        })
      ).event.decision,
    ).toBe("sent");
    clock += 10_000;
    expect((await service.notifyStart({ invocationId: "i2" })).event.decision).toBe("sent");
    expect(sendCalls).toBe(2);

    // 30 秒后第 2 次异常退出 + 恢复：在 300s 冷却内均被抑制。
    clock += 30_000;
    expect(
      (
        await service.notifyExit({
          serviceResult: "exit-code",
          exitStatus: "1",
          invocationId: "i2",
        })
      ).event.decision,
    ).toBe("suppressed_cooldown");
    clock += 10_000;
    expect((await service.notifyStart({ invocationId: "i3" })).event.decision).toBe(
      "suppressed_cooldown",
    );
    expect(sendCalls).toBe(2);

    // 但正常优雅重启不受异常冷却阻塞。
    clock += 10_000;
    await writeGracefulStopMarker(root, {
      invocationId: "i3",
      pid: 200,
      signal: "SIGTERM",
      stoppedAt: new Date(clock).toISOString(),
    });
    expect(
      (
        await service.notifyExit({
          serviceResult: "success",
          exitCode: "exited",
          exitStatus: "0",
          invocationId: "i3",
        })
      ).event.decision,
    ).toBe("sent");
    clock += 5_000;
    expect((await service.notifyStart({ invocationId: "i4" })).event.decision).toBe("sent");
    expect(sendCalls).toBe(4);
  });

  it("渠道未实现 createNoticeClient 时跳过并记为 no_capable_channel", async () => {
    const slackTarget: DeliveryTarget = {
      botId: "slack-bot",
      channel: "slack",
      tenantOrDomain: "team-1",
      chatId: "D123",
    };
    recordInbound(slackTarget, "direct", "evt-slack");

    const warnings: string[] = [];
    const service = new LifecycleNoticeService({
      config: makeConfig({
        bots: [makeBot({ id: "slack-bot", channel: "slack", credentialRef: "slack-support" })],
      }),
      credentials: DEFAULT_CREDENTIALS,
      state,
      registry: new Map([["slack", createFakeFactory("slack")]]),
      dataDir: root,
      onWarning: (msg) => warnings.push(msg),
    });

    const report = await service.notifyExit({ serviceResult: "exit-code", exitStatus: "1" });
    expect(report.event.decision).toBe("no_capable_channel");
    expect(report.deliveries).toHaveLength(1);
    expect(report.deliveries[0]?.status).toBe("skipped");
    expect(warnings.join("\n")).toContain("未实现生命周期提示能力");
  });

  it("单目标发送超时记为 unknown 且不挂起", async () => {
    recordInbound(directTarget, "direct", "evt-dm-timeout");

    const registry = new Map<string, ChannelAdapterFactory>([
      [
        "feishu",
        createFakeFactory("feishu", {
          noticeClient: () => ({
            send: () => new Promise<DeliveryReceipt>(() => {}),
          }),
        }),
      ],
    ]);

    const service = new LifecycleNoticeService({
      config: makeConfig(),
      credentials: DEFAULT_CREDENTIALS,
      state,
      registry,
      dataDir: root,
      sendTimeoutMs: 30,
      totalTimeoutMs: 200,
      onWarning: () => {},
    });

    const report = await service.notifyExit({ serviceResult: "exit-code", exitStatus: "1" });
    expect(report.event.decision).toBe("sent");
    expect(report.event.unknownCount).toBe(1);
    expect(report.deliveries[0]?.status).toBe("unknown");
  });

  it("写入超过上限的事件时自动裁剪旧记录", () => {
    for (let i = 0; i < 5; i++) {
      state.lifecycleEvents.record(
        {
          id: `evt-${i}`,
          kind: "exit",
          reason: "crash",
          occurredAt: `2026-12-26T04:00:0${i}.000Z`,
          decision: "suppressed_duplicate",
          targetCount: 0,
          deliveredCount: 0,
          failedCount: 0,
          unknownCount: 0,
        },
        [],
        3,
      );
    }

    const remaining = state.lifecycleEvents.list(10);
    expect(remaining.map((item) => item.id)).toEqual(["evt-4", "evt-3", "evt-2"]);
  });
});
