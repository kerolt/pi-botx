import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { notifyExitCommand } from "../../src/cli/commands/notify-exit.ts";
import { runDoctor } from "../../src/cli/doctor.ts";
import type { CliIo } from "../../src/cli/io.ts";
import { startAgentRuntime } from "../../src/cli/setup.ts";
import type { SystemdRunner } from "../../src/cli/systemd/systemctl.ts";
import { OWNERSHIP_MARKER, renderUnit } from "../../src/cli/systemd/unit.ts";
import {
  readPiImConfigOrDefault,
  withDataDirLock,
  writePiImConfigAtomic,
} from "../../src/core/config/store.ts";
import type {
  ChannelAdapter,
  ChannelAdapterFactory,
  DeliveryReceipt,
  LifecycleNotice,
} from "../../src/core/contracts/index.ts";
import { deliveryTargetKey } from "../../src/core/contracts/target.ts";
import {
  consumeGracefulStopMarker,
  writeGracefulStopMarker,
} from "../../src/core/lifecycle/event.ts";
import { StateStore } from "../../src/core/state/store.ts";
import { type CliFixture, createCliFixture } from "./fixtures.ts";

let fixture: CliFixture;

beforeEach(async () => {
  fixture = await createCliFixture();
});

afterEach(async () => {
  await fixture.cleanup();
});

function captureIo(): { io: CliIo; stdout: string[]; stderr: string[] } {
  const stdout: string[] = [];
  const stderr: string[] = [];

  return {
    io: {
      stdout: (text) => stdout.push(text),
      stderr: (text) => stderr.push(text),
    },
    stdout,
    stderr,
  };
}

function seedDirectInbound(chatId = "oc_dm_cli"): void {
  const store = StateStore.open({ path: join(fixture.paths.dataDir, "state.db") });
  store.inboundEvents.insert({
    botId: "support-bot",
    eventId: `evt_${chatId}`,
    targetKey: deliveryTargetKey({
      botId: "support-bot",
      channel: "feishu",
      tenantOrDomain: "tenant-1",
      chatId,
    }),
    receivedAt: "2026-12-26T03:00:00.000Z",
    conversationType: "direct",
  });
  store.close();
}

describe("pimo notify-exit 命令", () => {
  it("读取最新配置并发送退出提示，开关改动无需重启即生效", async () => {
    seedDirectInbound();
    await writeGracefulStopMarker(fixture.paths.dataDir, {
      invocationId: "inv-stop",
      pid: 999,
      signal: "SIGTERM",
      stoppedAt: "2026-12-26T04:00:00.000Z",
    });

    const sent: LifecycleNotice[] = [];
    const registry = (): ReadonlyMap<string, ChannelAdapterFactory> =>
      new Map([
        [
          "feishu",
          {
            channel: "feishu",
            create: () => ({}) as ChannelAdapter,
            createNoticeClient: () => ({
              send: async (target, notice): Promise<DeliveryReceipt> => {
                sent.push(notice);
                return {
                  id: "r-1",
                  target,
                  status: "delivered",
                  platformMessageId: "om_exit_1",
                  createdAt: "2026-12-26T04:00:01.000Z",
                };
              },
            }),
          },
        ],
      ]);

    const { io, stdout } = captureIo();
    const report = await notifyExitCommand({
      paths: fixture.paths,
      json: true,
      io,
      channelRegistry: registry,
      exitContext: {
        serviceResult: "success",
        exitCode: "exited",
        exitStatus: "0",
        invocationId: "inv-stop",
      },
    });

    expect(report.event.reason).toBe("graceful_stop");
    expect(report.event.decision).toBe("sent");
    expect(sent).toHaveLength(1);
    expect(JSON.parse(stdout.join("\n")).event.decision).toBe("sent");

    // 关闭 notifyOnExit 后下次退出直接生效。
    await withDataDirLock(fixture.paths.dataDir, async () => {
      const config = await readPiImConfigOrDefault(fixture.paths.configPath);
      await writePiImConfigAtomic(fixture.paths.configPath, {
        ...config,
        runtime: {
          ...config.runtime,
          lifecycle: { notifyOnExit: false, notifyOnStart: true },
        },
      });
    });

    const second = await notifyExitCommand({
      paths: fixture.paths,
      json: false,
      io: captureIo().io,
      channelRegistry: registry,
      exitContext: {
        serviceResult: "exit-code",
        exitStatus: "1",
        invocationId: "inv-crash",
      },
    });

    expect(second.event.decision).toBe("disabled");
    expect(sent).toHaveLength(1);
  });
});

describe("启动通知与残留标记清理", () => {
  it("启动后清理残留优雅停止标记并尽力发送启动提示", async () => {
    seedDirectInbound();
    await writeGracefulStopMarker(fixture.paths.dataDir, {
      invocationId: "stale-inv",
      pid: 1,
      signal: "SIGTERM",
      stoppedAt: "2026-12-26T03:00:00.000Z",
    });

    const sent: LifecycleNotice[] = [];
    const runtime = await startAgentRuntime({
      agentDir: fixture.agentDir,
      channelRegistry: () =>
        new Map([
          [
            "feishu",
            {
              channel: "feishu",
              create: () =>
                ({
                  capabilities: {
                    channel: "feishu",
                    threads: true,
                    streaming: false,
                    markdown: true,
                    cards: true,
                    media: { image: false, file: false },
                    interactions: [],
                  },
                  start: async () => {},
                  stop: async () => {},
                  status: () => ({ state: "connected", updatedAt: "2026-12-26T04:00:00.000Z" }),
                  send: async (msg) => ({
                    id: "r",
                    target: msg.target,
                    status: "delivered",
                    platformMessageId: "om_1",
                    createdAt: "2026-12-26T04:00:00.000Z",
                  }),
                }) as ChannelAdapter,
              createNoticeClient: () => ({
                send: async (target, notice) => {
                  sent.push(notice);
                  return {
                    id: "r-start",
                    target,
                    status: "delivered",
                    platformMessageId: "om_start_1",
                    createdAt: "2026-12-26T04:00:00.000Z",
                  };
                },
              }),
            },
          ],
        ]),
    });

    try {
      expect(await consumeGracefulStopMarker(fixture.paths.dataDir)).toBeUndefined();
      expect(sent).toHaveLength(1);
      expect(sent[0]?.kind).toBe("start");
      expect(runtime.state.lifecycleEvents.latest()?.decision).toBe("sent");
    } finally {
      await runtime.stop();
    }
  });
});

describe("doctor 检查已安装单元的 ExecStopPost", () => {
  function fakeSystemctl(unitPath: string): SystemdRunner {
    return async (args) => {
      if (args[0] === "show-environment") {
        return { code: 0, stdout: "HOME=/tmp\n", stderr: "" };
      }

      if (args[0] === "show") {
        return {
          code: 0,
          stdout: [
            "LoadState=loaded",
            "ActiveState=active",
            "SubState=running",
            "UnitFileState=enabled",
            `FragmentPath=${unitPath}`,
          ].join("\n"),
          stderr: "",
        };
      }

      return { code: 0, stdout: "", stderr: "" };
    };
  }

  it("已安装的受管单元缺少 ExecStopPost 时标记失败，更新后通过", async () => {
    const unitDir = join(fixture.root, "systemd");
    const unitPath = join(unitDir, "pimo.service");
    await mkdir(unitDir, { recursive: true });

    const oldUnit = [
      "[Unit]",
      OWNERSHIP_MARKER,
      "Description=Pimo gateway",
      "[Service]",
      `Environment="PI_CODING_AGENT_DIR=${fixture.paths.agentDir}"`,
      "ExecStart=/usr/bin/node /opt/pimo/dist/cli/index.js run",
      "",
    ].join("\n");
    await writeFile(unitPath, oldUnit, "utf8");

    const failedReport = await runDoctor(fixture.paths, { systemctl: fakeSystemctl(unitPath) });
    const failedCheck = failedReport.checks.find((check) => check.name === "lifecycle");
    expect(failedReport.ok).toBe(false);
    expect(failedCheck?.ok).toBe(false);
    expect(failedCheck?.detail).toContain("缺少 ExecStopPost");

    const updatedUnit = renderUnit({
      agentDir: fixture.paths.agentDir,
      homeDir: fixture.root,
      nodeExecutable: "/usr/bin/node",
      cliEntry: "/opt/pimo/dist/cli/index.js",
    });
    await writeFile(unitPath, updatedUnit, "utf8");

    const okReport = await runDoctor(fixture.paths, { systemctl: fakeSystemctl(unitPath) });
    const okCheck = okReport.checks.find((check) => check.name === "lifecycle");
    expect(okReport.ok).toBe(true);
    expect(okCheck?.ok).toBe(true);
  });
});
