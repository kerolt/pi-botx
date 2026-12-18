import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { controlRequest } from "../../src/cli/client.ts";
import type { CliIo } from "../../src/cli/io.ts";
import { runCli } from "../../src/cli/main.ts";
import type { AgentRuntime } from "../../src/cli/setup.ts";
import { startAgentRuntime } from "../../src/cli/setup.ts";
import type { StatusResponse } from "../../src/core/control/types.ts";
import type { ScheduledJob, ScheduledJobRun } from "../../src/core/state/types.ts";
import { type CliFixture, createCliFixture } from "../cli/fixtures.ts";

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

async function createJob(): Promise<ScheduledJob> {
  return controlRequest<ScheduledJob>(runtime.socketPath, "/v1/jobs", {
    method: "POST",
    body: {
      botId: "support-bot",
      chatId: "oc_control",
      threadId: "omt_control",
      tenantOrDomain: "tenant-control",
      title: "控制接口任务",
      kind: "command",
      command: "printf ok",
      expression: "0 9 * * *",
      timezone: "UTC",
    },
  });
}

async function cli(...args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  const out: string[] = [];
  const err: string[] = [];
  const io: CliIo = {
    stdout: (text) => out.push(text),
    stderr: (text) => err.push(text),
  };

  const code = await runCli(["node", "pi-im", "--agent-dir", fixture.agentDir, ...args], io);

  return { code, stdout: out.join("\n"), stderr: err.join("\n") };
}

describe("定时任务控制接口", () => {
  it("创建、查询、暂停、恢复与删除任务", async () => {
    const created = await createJob();

    expect(created.chatId).toBe("oc_control");
    expect(created.threadId).toBe("omt_control");

    const listed = await controlRequest<ScheduledJob[]>(runtime.socketPath, "/v1/jobs");
    expect(listed.map((job) => job.id)).toEqual([created.id]);

    const shown = await controlRequest<ScheduledJob>(runtime.socketPath, `/v1/jobs/${created.id}`);
    expect(shown.title).toBe("控制接口任务");

    const paused = await controlRequest<ScheduledJob>(
      runtime.socketPath,
      `/v1/jobs/${created.id}/pause`,
      { method: "POST" },
    );
    expect(paused.status).toBe("paused");
    expect(paused.nextRunAt).toBeUndefined();

    const resumed = await controlRequest<ScheduledJob>(
      runtime.socketPath,
      `/v1/jobs/${created.id}/resume`,
      { method: "POST" },
    );
    expect(resumed.status).toBe("active");

    const updated = await controlRequest<ScheduledJob>(
      runtime.socketPath,
      `/v1/jobs/${created.id}`,
      { method: "POST", body: { title: "改名后的任务" } },
    );
    expect(updated.title).toBe("改名后的任务");

    await controlRequest(runtime.socketPath, `/v1/jobs/${created.id}/remove`, { method: "POST" });

    await expect(
      controlRequest(runtime.socketPath, `/v1/jobs/${created.id}`),
    ).rejects.toMatchObject({ status: 404 });
  });

  it("立即执行并记录运行结果", async () => {
    const created = await createJob();

    const run = await controlRequest<ScheduledJobRun>(
      runtime.socketPath,
      `/v1/jobs/${created.id}/run`,
      { method: "POST" },
    );

    expect(run.state).toBe("failed");
    expect(run.error).toContain("渠道未连接");

    const history = await controlRequest<ScheduledJobRun[]>(
      runtime.socketPath,
      `/v1/jobs/${created.id}/runs`,
    );
    expect(history.map((entry) => entry.state)).toEqual(["failed"]);
  });

  it("状态接口报告任务计数", async () => {
    await createJob();

    const status = await controlRequest<StatusResponse>(runtime.socketPath, "/v1/status");

    expect(status.jobs.active).toBe(1);
  });

  it("非法日程按请求错误返回", async () => {
    await expect(
      controlRequest<ScheduledJob>(runtime.socketPath, "/v1/jobs", {
        method: "POST",
        body: {
          botId: "support-bot",
          chatId: "oc_control",
          tenantOrDomain: "tenant-control",
          title: "错误日程",
          kind: "command",
          command: "true",
          expression: "* * * * *",
          timezone: "UTC",
        },
      }),
    ).rejects.toMatchObject({ status: 400 });
  });
});

describe("job 子命令", () => {
  it("list、pause、resume、history 通过控制接口工作", async () => {
    const created = await createJob();

    const listed = await cli("job", "list", "--json");
    expect(listed.code).toBe(0);
    expect((JSON.parse(listed.stdout) as ScheduledJob[]).map((job) => job.id)).toEqual([
      created.id,
    ]);

    const paused = await cli("job", "pause", created.id, "--json");
    expect(paused.code).toBe(0);
    expect((JSON.parse(paused.stdout) as ScheduledJob).status).toBe("paused");

    const resumed = await cli("job", "resume", created.id, "--json");
    expect((JSON.parse(resumed.stdout) as ScheduledJob).status).toBe("active");

    const history = await cli("job", "history", created.id, "--json");
    expect(history.code).toBe(0);
    expect(JSON.parse(history.stdout)).toEqual([]);
  });

  it("add 通过 --command 创建任务，show 与 remove 使用真实记录", async () => {
    const added = await cli(
      "job",
      "add",
      "--bot",
      "support-bot",
      "--chat",
      "oc_cli",
      "--tenant",
      "tenant-cli",
      "--title",
      "CLI 任务",
      "--expression",
      "0 9 * * *",
      "--timezone",
      "UTC",
      "--command",
      "true",
      "--json",
    );

    expect(added.code).toBe(0);

    const job = JSON.parse(added.stdout) as ScheduledJob;

    expect(job.kind).toBe("command");
    expect(job.chatId).toBe("oc_cli");

    const shown = await cli("job", "show", job.id, "--json");
    expect((JSON.parse(shown.stdout) as ScheduledJob).title).toBe("CLI 任务");

    const removed = await cli("job", "remove", job.id, "--json");
    expect(removed.code).toBe(0);
    expect(JSON.parse(removed.stdout)).toEqual({ id: job.id });
  });

  it("控制服务未运行时提示先启动服务", async () => {
    await runtime.stop();
    runtime = await startAgentRuntime({ agentDir: fixture.agentDir });
    await runtime.stop();

    const result = await cli("--data-dir", fixture.paths.dataDir, "job", "list", "--json");

    expect(result.code).toBe(1);
    expect(result.stderr).toContain("控制服务未运行");
  });
});
