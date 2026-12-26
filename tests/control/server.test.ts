import { stat, writeFile } from "node:fs/promises";
import { request } from "node:http";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CliError, controlRequest } from "../../src/cli/client.ts";
import type { AgentRuntime } from "../../src/cli/setup.ts";
import { startAgentRuntime } from "../../src/cli/setup.ts";
import { deliveryTargetKey } from "../../src/core/contracts/target.ts";
import { removeStaleSocket } from "../../src/core/control/server.ts";
import type {
  BotDetail,
  BotSummary,
  PersonaSummary,
  SessionSummary,
  StatusResponse,
  UnknownTurnSummary,
} from "../../src/core/control/types.ts";
import type { PersonaPreset } from "../../src/core/domain/persona.ts";
import { type CliFixture, createCliFixture } from "../cli/fixtures.ts";
import { inbound } from "../gateway/fixtures.ts";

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

function seedTurn(id: string, eventId: string, state: "queued" | "unknown"): string {
  const message = inbound({ eventId, chatId: `oc_${eventId}` });
  const targetKey = deliveryTargetKey(message.target);

  runtime.state.transaction(() => {
    runtime.state.inboundEvents.insert({
      botId: "support-bot",
      eventId,
      targetKey,
      receivedAt: message.receivedAt,
    });
    runtime.state.turns.enqueue({
      id,
      botId: "support-bot",
      eventId,
      targetKey,
      createdAt: message.receivedAt,
      payloadJson: JSON.stringify(message),
    });
  });

  if (state === "unknown") {
    runtime.state.turns.claimNext(targetKey);
    runtime.state.turns.updateState(id, "unknown", { error: "结果未知" });
  }

  return targetKey;
}

describe("控制接口", () => {
  it("创建 0600 权限的 Unix Socket", async () => {
    const info = await stat(runtime.socketPath);

    expect(info.isSocket()).toBe(true);
    expect(info.mode & 0o777).toBe(0o600);
  });

  it("返回网关状态", async () => {
    const status = await controlRequest<StatusResponse>(runtime.socketPath, "/v1/status");

    expect(status.gateway.pid).toBe(process.pid);
    expect(status.gateway.startedAt).toMatch(/Z$/);
    expect(status.channels).toEqual([]);
    expect(status.queue.queued).toBe(0);
    expect(status.database.schemaVersion).toBe(10);
    expect(status.sessions.bindings).toBe(0);
    expect(status.lifecycle).toMatchObject({
      notifyOnExit: true,
      notifyOnStart: true,
      cooldownSeconds: 300,
    });
  });

  it("列出与查看机器人，不泄露凭据内容", async () => {
    const bots = await controlRequest<BotSummary[]>(runtime.socketPath, "/v1/bots");

    expect(bots).toHaveLength(1);
    expect(bots[0]).toMatchObject({ id: "support-bot", hasCredential: true });
    expect(JSON.stringify(bots)).not.toContain("test-secret");

    const bot = await controlRequest<BotDetail>(runtime.socketPath, "/v1/bots/support-bot");
    expect(bot.personaId).toBe("support-engineer");
    expect(bot.workspace).toBe(fixture.workspace);
  });

  it("列出与查看人格", async () => {
    const personas = await controlRequest<PersonaSummary[]>(runtime.socketPath, "/v1/personas");

    expect(personas).toEqual([
      { id: "support-engineer", name: "支持工程师", description: "回答构建问题" },
    ]);

    const persona = await controlRequest<PersonaPreset>(
      runtime.socketPath,
      "/v1/personas/support-engineer",
    );
    expect(persona.systemPrompt).toContain("支持工程师");
  });

  it("列出会话绑定", async () => {
    const targetKey = deliveryTargetKey(inbound({ eventId: "evt_binding" }).target);
    runtime.state.bindings.upsert({
      targetKey,
      botId: "support-bot",
      channel: "feishu",
      tenantOrDomain: "tenant-100",
      chatId: "oc_direct",
      sessionFile: "/tmp/session.jsonl",
      personaId: "support-engineer",
      personaSnapshot: "人格正文",
      personaDefinition: JSON.stringify({
        id: "support-engineer",
        name: "支持工程师",
        systemPrompt: "人格正文",
      }),
    });

    const sessions = await controlRequest<SessionSummary[]>(runtime.socketPath, "/v1/sessions");

    expect(sessions).toHaveLength(1);
    expect(sessions[0]?.targetKey).toBe(targetKey);
  });

  it("列出结果未知的任务并支持丢弃", async () => {
    seedTurn("turn_unknown", "evt_unknown", "unknown");

    const unknown = await controlRequest<UnknownTurnSummary[]>(
      runtime.socketPath,
      "/v1/turns/unknown",
    );
    expect(unknown.map((turn) => turn.id)).toEqual(["turn_unknown"]);

    const resolved = await controlRequest<{ id: string; state: string }>(
      runtime.socketPath,
      "/v1/turns/unknown/turn_unknown/resolve",
      { method: "POST", body: { action: "discard" } },
    );
    expect(resolved).toEqual({
      id: "turn_unknown",
      state: "cancelled",
      targetKey: expect.any(String),
    });

    const remaining = await controlRequest<UnknownTurnSummary[]>(
      runtime.socketPath,
      "/v1/turns/unknown",
    );
    expect(remaining).toEqual([]);
  });

  it("支持重试结果未知的任务", async () => {
    seedTurn("turn_retry", "evt_retry", "unknown");

    const resolved = await controlRequest<{ id: string; state: string }>(
      runtime.socketPath,
      "/v1/turns/unknown/turn_retry/resolve",
      { method: "POST", body: { action: "retry" } },
    );

    expect(resolved).toEqual({ id: "turn_retry", state: "queued", targetKey: expect.any(String) });
  });

  it("接受纯文本的 resolve 请求体", async () => {
    seedTurn("turn_text", "evt_text", "unknown");

    const response = await rawRequest(
      runtime.socketPath,
      "/v1/turns/unknown/turn_text/resolve",
      "discard",
    );

    expect(response.status).toBe(200);
    expect(JSON.parse(response.body).state).toBe("cancelled");
  });

  it("校验 resolve 请求体", async () => {
    seedTurn("turn_invalid", "evt_invalid", "unknown");

    await expect(
      controlRequest(runtime.socketPath, "/v1/turns/unknown/turn_invalid/resolve", {
        method: "POST",
        body: { action: "restart" },
      }),
    ).rejects.toMatchObject({ status: 400 });
  });

  it("未知路由与不存在的资源返回 404", async () => {
    await expect(controlRequest(runtime.socketPath, "/v1/nope")).rejects.toBeInstanceOf(CliError);
    await expect(controlRequest(runtime.socketPath, "/v1/nope")).rejects.toMatchObject({
      status: 404,
    });
    await expect(controlRequest(runtime.socketPath, "/v1/bots/missing")).rejects.toMatchObject({
      status: 404,
    });
    await expect(controlRequest(runtime.socketPath, "/v1/personas/missing")).rejects.toMatchObject({
      status: 404,
    });
  });

  it("路径参数编码无效时返回 400", async () => {
    await expect(controlRequest(runtime.socketPath, "/v1/bots/%E0%A4%A")).rejects.toMatchObject({
      status: 400,
    });
    await expect(controlRequest(runtime.socketPath, "/v1/bots/%E0%A4%A")).rejects.toThrow(
      "路径参数编码无效",
    );
  });

  it("拒绝对非 unknown 任务的 resolve", async () => {
    seedTurn("turn_queued", "evt_queued", "queued");

    await expect(
      controlRequest(runtime.socketPath, "/v1/turns/unknown/turn_queued/resolve", {
        method: "POST",
        body: { action: "retry" },
      }),
    ).rejects.toMatchObject({ status: 409 });
  });

  it("停止后移除 Socket 并拒绝连接", async () => {
    await runtime.stop();

    await expect(controlRequest(runtime.socketPath, "/v1/status")).rejects.toThrow(
      "无法连接控制服务",
    );
    await expect(stat(runtime.socketPath)).rejects.toThrow();
  });
});

describe("removeStaleSocket", () => {
  it("只忽略 ENOENT，其他 stat 错误直接抛出", async () => {
    const parentFile = join(fixture.root, "parent-file");
    await writeFile(parentFile, "x");

    await expect(removeStaleSocket(join(parentFile, "control.sock"))).rejects.toThrow(/ENOTDIR/);
  });
});

function rawRequest(
  socketPath: string,
  path: string,
  body: string,
): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const stream = request(
      {
        socketPath,
        path,
        method: "POST",
        headers: {
          "content-type": "text/plain",
          "content-length": Buffer.byteLength(body).toString(),
        },
      },
      (response) => {
        const chunks: Buffer[] = [];

        response.on("data", (chunk: Buffer) => chunks.push(chunk));
        response.on("end", () => {
          resolve({
            status: response.statusCode ?? 0,
            body: Buffer.concat(chunks).toString("utf8"),
          });
        });
      },
    );

    stream.on("error", reject);
    stream.write(body);
    stream.end();
  });
}
