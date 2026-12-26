import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CliError, controlRequest } from "../../src/cli/client.ts";
import { botListCommand, botShowCommand } from "../../src/cli/commands/bot.ts";
import { commandPanelSummary } from "../../src/cli/commands/common.ts";
import { personaListCommand, personaShowCommand } from "../../src/cli/commands/persona.ts";
import { sessionListCommand, sessionShowCommand } from "../../src/cli/commands/session.ts";
import { statusCommand } from "../../src/cli/commands/status.ts";
import { doctorCommand, runDoctor } from "../../src/cli/doctor.ts";
import type { CliIo } from "../../src/cli/io.ts";
import { type AgentRuntime, startAgentRuntime } from "../../src/cli/setup.ts";
import { deliveryTargetKey } from "../../src/core/contracts/target.ts";
import type { StatusResponse } from "../../src/core/control/types.ts";
import { StateStore } from "../../src/core/state/store.ts";
import { inbound } from "../gateway/fixtures.ts";
import { type CliFixture, createCliFixture } from "./fixtures.ts";

let fixture: CliFixture;
let runtime: AgentRuntime;

beforeEach(async () => {
  fixture = await createCliFixture();
  runtime = await startAgentRuntime({ agentDir: fixture.agentDir });
});

afterEach(async () => {
  await runtime.stop();
  await fixture.cleanup();
});

function captureIo(): { io: CliIo; stdout: string[]; stderr: string[] } {
  const stdout: string[] = [];
  const stderr: string[] = [];

  return {
    io: {
      stdout: (text) => {
        stdout.push(text);
      },
      stderr: (text) => {
        stderr.push(text);
      },
    },
    stdout,
    stderr,
  };
}

describe("CLI 只读命令", () => {
  it("status 输出 JSON", async () => {
    const { io, stdout } = captureIo();

    await statusCommand({ socketPath: runtime.socketPath, json: true, io });

    const status = JSON.parse(stdout.join("\n")) as StatusResponse;
    expect(status.gateway.pid).toBe(process.pid);
  });

  it("status 输出人类可读结果", async () => {
    const { io, stdout } = captureIo();

    await statusCommand({ socketPath: runtime.socketPath, json: false, io });

    expect(stdout.join("\n")).toContain("网关：运行中");
    expect(stdout.join("\n")).toMatch(/启动时间：\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/m);
    expect(stdout.join("\n")).toContain("会话绑定：0");
    expect(stdout.join("\n")).toContain("生命周期提示：退出提示 开启，启动提示 开启");
  });

  it("bot list 与 bot show 输出 JSON", async () => {
    const { io, stdout } = captureIo();

    await botListCommand({ paths: fixture.paths, socketPath: runtime.socketPath, json: true, io });
    expect(JSON.parse(stdout.join("\n"))).toHaveLength(1);

    stdout.length = 0;
    await botShowCommand({
      id: "support-bot",
      paths: fixture.paths,
      socketPath: runtime.socketPath,
      json: true,
      io,
    });
    expect(JSON.parse(stdout.join("\n"))).toMatchObject({ id: "support-bot" });
  });

  it("persona list 与 persona show 输出 JSON", async () => {
    const { io, stdout } = captureIo();

    await personaListCommand({
      paths: fixture.paths,
      socketPath: runtime.socketPath,
      json: true,
      io,
    });
    expect(JSON.parse(stdout.join("\n"))).toEqual([
      { id: "support-engineer", name: "支持工程师", description: "回答构建问题" },
    ]);

    stdout.length = 0;
    await personaShowCommand({
      id: "support-engineer",
      paths: fixture.paths,
      socketPath: runtime.socketPath,
      json: true,
      io,
    });
    expect(JSON.parse(stdout.join("\n"))).toMatchObject({ id: "support-engineer" });
  });

  it("session list 与 show 使用真实绑定", async () => {
    const message = inbound({ eventId: "evt_cli" });
    const targetKey = deliveryTargetKey(message.target);

    runtime.state.bindings.upsert({
      targetKey,
      botId: "support-bot",
      channel: "feishu",
      tenantOrDomain: "tenant-100",
      chatId: "oc_direct",
      sessionFile: "/tmp/cli-session.jsonl",
      personaId: "support-engineer",
      personaSnapshot: "人格正文",
    });

    const { io, stdout } = captureIo();
    await sessionListCommand({ socketPath: runtime.socketPath, json: true, io });
    expect(JSON.parse(stdout.join("\n"))).toHaveLength(1);

    stdout.length = 0;
    await sessionShowCommand({ id: targetKey, socketPath: runtime.socketPath, json: true, io });
    expect(JSON.parse(stdout.join("\n"))).toMatchObject({ targetKey });
  });

  it("session show 对不存在的绑定返回错误", async () => {
    const { io } = captureIo();

    await expect(
      sessionShowCommand({ id: "missing", socketPath: runtime.socketPath, json: true, io }),
    ).rejects.toBeInstanceOf(CliError);
  });

  it("doctor 通过全部检查并输出 JSON", async () => {
    const { io, stdout } = captureIo();

    const code = await doctorCommand({ paths: fixture.paths, json: true, io });
    const report = JSON.parse(stdout.join("\n")) as {
      ok: boolean;
      checks: Array<{ name: string; ok: boolean; detail: string }>;
    };

    expect(code).toBe(0);
    expect(report.ok).toBe(true);
    expect(report.checks).toHaveLength(9);

    const lifecycleCheck = report.checks.find((check) => check.name === "lifecycle");
    expect(lifecycleCheck?.ok).toBe(true);
    expect(lifecycleCheck?.detail).toContain("退出提示 开启，启动提示 开启");
    expect(lifecycleCheck?.detail).toContain("feishu（支持）");

    const runtimeCheck = report.checks.find((check) => check.name === "pi-runtime");
    expect(runtimeCheck?.ok).toBe(true);
    expect(runtimeCheck?.detail).toMatch(/^模型目录包含 \d+ 个模型$/);
  });
});

describe("命令面板摘要", () => {
  it("带面板结果时输出计数", () => {
    expect(
      commandPanelSummary({
        commands: { added: ["help"], updated: ["status"], removed: [], failed: [] },
      }),
    ).toBe("新增 1 条，更新 1 条，删除 0 条");

    expect(
      commandPanelSummary({
        commands: {
          added: [],
          updated: [],
          removed: [],
          failed: [{ command: "help", reason: "拒绝" }],
        },
      }),
    ).toBe("新增 0 条，更新 0 条，删除 0 条，失败 1 条");
  });

  it("失败时输出原因，没有结果时返回空", () => {
    expect(commandPanelSummary({ commandPanelError: "权限不足" })).toBe("同步失败：权限不足");
    expect(commandPanelSummary({})).toBeUndefined();
  });
});

describe("doctor 检查失败", () => {
  it("凭据权限不是 0600 时报告失败", async () => {
    const fixtureWithBadMode = await createCliFixture({ credentialsMode: 0o644 });

    try {
      const report = await runDoctor(fixtureWithBadMode.paths);
      const credentials = report.checks.find((check) => check.name === "credentials");

      expect(report.ok).toBe(false);
      expect(credentials?.ok).toBe(false);
      expect(credentials?.detail).toContain("0600");
    } finally {
      await fixtureWithBadMode.cleanup();
    }
  });
});

describe("run 启停", () => {
  it("启动后可以访问，停止后关闭 Socket 与状态库", async () => {
    const status = await controlRequest<StatusResponse>(runtime.socketPath, "/v1/status");
    expect(status.gateway.pid).toBe(process.pid);

    await runtime.stop();

    await expect(controlRequest(runtime.socketPath, "/v1/status")).rejects.toThrow(
      "无法连接控制服务",
    );

    const store = StateStore.open({ path: `${fixture.paths.dataDir}/state.db` });
    store.close();
  });
});
