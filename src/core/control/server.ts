import { chmod, lstat, mkdir, rm } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { connect } from "node:net";
import { dirname } from "node:path";
import { Type } from "typebox";
import { ContractError, createParser } from "../contracts/validation.ts";
import { JobError } from "../jobs/schedule.ts";
import { StateError } from "../state/errors.ts";
import type { TurnResolutionAction } from "../state/types.ts";
import { ControlError } from "./errors.ts";
import { parseCreateJobBody, parseUpdateJobBody } from "./jobs.ts";
import { parseSendBody } from "./send.ts";
import type { ControlService } from "./service.ts";
import { parseBindSessionBody, parseUnbindSessionBody } from "./sessions.ts";

const MAX_BODY_BYTES = 256 * 1024;

export const ResolveUnknownBodySchema = Type.Union([
  Type.Object(
    {
      action: Type.Union([Type.Literal("retry"), Type.Literal("discard")]),
    },
    { additionalProperties: false },
  ),
  Type.Literal("retry"),
  Type.Literal("discard"),
]);

type ResolveUnknownBody = ReturnType<typeof parseResolveBody>;

const parseResolveBody = createParser(ResolveUnknownBodySchema, "resolve 请求");

export interface ControlServerOptions {
  socketPath: string;
  /** 可选。未提供时可先占住 Socket，稍后调用 `attach()`。 */
  service?: ControlService;
}

/**
 * HTTP/JSON over Unix Socket 控制服务。Socket 权限固定为 0600。
 * 启动时先占住端点，用来在修改状态前拿到同一 agent directory 的独占权。
 */
export class ControlServer {
  readonly socketPath: string;
  #service: ControlService | undefined;
  #server: Server | undefined;
  #unavailable = false;

  constructor(options: ControlServerOptions) {
    this.socketPath = options.socketPath;
    this.#service = options.service;
  }

  get isListening(): boolean {
    return this.#server !== undefined;
  }

  /** 绑定控制服务实例。只能设置一次。 */
  attach(service: ControlService): void {
    if (this.#service !== undefined) {
      throw new ControlError(409, "控制服务已经绑定");
    }

    this.#service = service;
  }

  /**
   * 立即停止服务响应但保留 Socket 占用，用于停止流程的早期阶段。
   * 之后的请求返回 503，重叠启动仍会在绑定阶段失败。
   */
  markUnavailable(): void {
    this.#service = undefined;
    this.#unavailable = true;
  }

  async start(): Promise<void> {
    if (this.#server !== undefined) {
      return;
    }

    await mkdir(dirname(this.socketPath), { recursive: true, mode: 0o700 });
    await removeStaleSocket(this.socketPath);

    const server = createServer((request, response) => {
      void this.#handle(request, response);
    });

    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(this.socketPath, () => {
        server.off("error", reject);
        resolve();
      });
    });

    try {
      await chmod(this.socketPath, 0o600);
    } catch (error) {
      await closeServer(server);
      throw error;
    }

    this.#server = server;
  }

  async stop(): Promise<void> {
    const server = this.#server;

    if (server === undefined) {
      return;
    }

    this.#server = undefined;
    // Node.js 在关闭 Unix Socket 服务器时会移除自己创建的路径。
    // 不做无条件 rm，避免误删其他实例刚建立的新端点。
    await closeServer(server);
  }

  async #handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    try {
      const url = new URL(request.url ?? "/", "http://localhost");
      const body = await this.#dispatch(request.method ?? "GET", url.pathname, request);

      writeJson(response, 200, body);
    } catch (error) {
      if (error instanceof ControlError) {
        writeJson(response, error.status, { error: error.message });
        return;
      }

      if (
        error instanceof ContractError ||
        error instanceof StateError ||
        error instanceof JobError
      ) {
        writeJson(response, 400, { error: error.message });
        return;
      }
      writeJson(response, 500, {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  async #dispatch(method: string, path: string, request: IncomingMessage): Promise<unknown> {
    const service = this.#service;

    if (service === undefined) {
      throw new ControlError(503, this.#unavailable ? "控制服务已停止接收" : "控制服务正在启动");
    }
    if (method === "GET") {
      if (path === "/v1/status") {
        return service.status();
      }

      if (path === "/v1/bots") {
        return service.listBots();
      }

      if (path === "/v1/personas") {
        return service.listPersonas();
      }

      if (path === "/v1/sessions") {
        return service.listSessions();
      }

      if (path === "/v1/turns/unknown") {
        return service.listUnknownTurns();
      }

      if (path === "/v1/jobs") {
        return service.listJobs();
      }

      const jobId = matchPath(path, /^\/v1\/jobs\/([^/]+)$/);
      if (jobId !== undefined) {
        return service.getJob(jobId);
      }

      const jobRunsId = matchPath(path, /^\/v1\/jobs\/([^/]+)\/runs$/);
      if (jobRunsId !== undefined) {
        return service.listJobRuns(jobRunsId);
      }

      const botId = matchPath(path, /^\/v1\/bots\/([^/]+)$/);
      if (botId !== undefined) {
        return service.getBot(botId);
      }

      const personaId = matchPath(path, /^\/v1\/personas\/([^/]+)$/);
      if (personaId !== undefined) {
        return service.getPersona(personaId);
      }
    }

    if (method === "POST") {
      if (path === "/v1/reload") {
        const raw = await readBody(request);
        if (raw.trim() !== "") throw new ControlError(400, "reload 不接受请求体");
        return service.reload();
      }

      if (path === "/v1/send") {
        const raw = await readBody(request);
        const body = parseSendBody(parseBodyValue(raw));

        return service.send(body);
      }

      if (path === "/v1/sessions/bind") {
        const raw = await readBody(request);
        const body = parseBindSessionBody(parseBodyValue(raw));

        return service.bindSession(body);
      }

      if (path === "/v1/sessions/unbind") {
        const raw = await readBody(request);
        const body = parseUnbindSessionBody(parseBodyValue(raw));

        return service.unbindSession(body);
      }

      if (path === "/v1/jobs") {
        const raw = await readBody(request);
        const body = parseCreateJobBody(parseBodyValue(raw));

        return service.createJob(body);
      }

      const updateJobId = matchPath(path, /^\/v1\/jobs\/([^/]+)$/);
      if (updateJobId !== undefined) {
        const raw = await readBody(request);
        const body = parseUpdateJobBody(parseBodyValue(raw));

        return service.updateJob(updateJobId, body);
      }

      const jobAction = matchPath(path, /^\/v1\/jobs\/([^/]+)\/(pause|resume|run|remove)$/);
      if (jobAction !== undefined) {
        return dispatchJobAction(service, path, jobAction);
      }

      const connectBotId = matchPath(path, /^\/v1\/bots\/([^/]+)\/connect$/);
      if (connectBotId !== undefined) {
        return service.connectBot(connectBotId);
      }

      const disconnectBotId = matchPath(path, /^\/v1\/bots\/([^/]+)\/disconnect$/);
      if (disconnectBotId !== undefined) {
        return service.disconnectBot(disconnectBotId);
      }

      const testBotId = matchPath(path, /^\/v1\/bots\/([^/]+)\/test$/);
      if (testBotId !== undefined) {
        return service.testBot(testBotId);
      }

      const streamingBotId = matchPath(path, /^\/v1\/bots\/([^/]+)\/streaming$/);
      if (streamingBotId !== undefined) {
        const raw = await readBody(request);

        return service.setBotStreaming(streamingBotId, parseStreamingBody(raw));
      }

      const turnId = matchPath(path, /^\/v1\/turns\/unknown\/([^/]+)\/resolve$/);

      if (turnId !== undefined) {
        const raw = await readBody(request);
        const body = parseResolveBody(parseBodyValue(raw));

        return service.resolveUnknown(turnId, resolveActionOf(body));
      }
    }

    throw new ControlError(404, `未知路由：${method} ${path}`);
  }
}

function resolveActionOf(body: ResolveUnknownBody): TurnResolutionAction {
  return typeof body === "string" ? body : body.action;
}

/** 立即执行、暂停、恢复与删除共用同一组路径后缀。 */
function dispatchJobAction(
  service: ControlService,
  path: string,
  jobId: string,
): unknown | Promise<unknown> {
  if (path.endsWith("/pause")) return service.pauseJob(jobId);
  if (path.endsWith("/resume")) return service.resumeJob(jobId);
  if (path.endsWith("/run")) return service.runJob(jobId);

  return service.removeJob(jobId);
}

/** JSON 请求体解析为值，非 JSON 文本按纯文本处理。 */
function parseBodyValue(raw: string): unknown {
  const trimmed = raw.trim();

  if (trimmed === "") {
    return trimmed;
  }

  try {
    return JSON.parse(trimmed);
  } catch {
    return trimmed;
  }
}

/** streaming 路由的请求体：只接受 { streaming: boolean }。 */
function parseStreamingBody(raw: string): boolean {
  const body = parseBodyValue(raw);

  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    throw new ControlError(400, "streaming 请求体必须是对象");
  }

  const value = (body as { streaming?: unknown }).streaming;

  if (typeof value !== "boolean") {
    throw new ControlError(400, "streaming 必须是布尔值");
  }

  return value;
}

function matchPath(path: string, pattern: RegExp): string | undefined {
  const match = pattern.exec(path);
  const value = match?.[1];

  if (value === undefined) {
    return undefined;
  }

  try {
    return decodeURIComponent(value);
  } catch {
    throw new ControlError(400, `路径参数编码无效：${value}`);
  }
}

function isMissingPath(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT";
}

async function readBody(request: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;

  for await (const chunk of request) {
    const buffer = Buffer.from(chunk as Uint8Array);
    size += buffer.length;

    if (size > MAX_BODY_BYTES) {
      throw new ControlError(413, `请求体超过 ${MAX_BODY_BYTES} 字节`);
    }

    chunks.push(buffer);
  }

  return Buffer.concat(chunks).toString("utf8");
}

function writeJson(response: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);

  response.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(payload).toString(),
  });
  response.end(payload);
}

/**
 * 清理陈旧 Socket。只有文件不存在时视为无需清理，
 * 其他 lstat 错误直接抛出。
 */
export async function removeStaleSocket(socketPath: string): Promise<void> {
  let stats: Awaited<ReturnType<typeof lstat>>;

  try {
    stats = await lstat(socketPath);
  } catch (error) {
    if (isMissingPath(error)) {
      return;
    }

    throw error;
  }

  // 符号链接保留原文件与其目标；只处理确认为 Socket 的路径。
  if (stats.isSymbolicLink()) {
    throw new ControlError(409, `控制接口路径是符号链接，保留现有文件：${socketPath}`);
  }

  if (!stats.isSocket()) {
    throw new ControlError(409, `控制接口路径已存在但不是 Socket：${socketPath}`);
  }

  const probe = await probeSocket(socketPath);

  if (probe === "connected") {
    throw new ControlError(409, `控制接口已被占用：${socketPath}`);
  }

  if (probe !== "refused") {
    throw new ControlError(409, `无法确认控制接口已停止，保留现有路径：${socketPath}（${probe}）`);
  }

  await rm(socketPath, { force: true });
}

type SocketProbe = "connected" | "refused" | string;

/** 探测 Socket 是否仍在监听。只有连接被拒绝才视为陈旧端点。 */
function probeSocket(socketPath: string): Promise<SocketProbe> {
  return new Promise<SocketProbe>((resolve) => {
    const socket = connect(socketPath);

    socket.once("connect", () => {
      socket.destroy();
      resolve("connected");
    });

    socket.once("error", (error: NodeJS.ErrnoException) => {
      socket.destroy();
      resolve(error.code === "ECONNREFUSED" ? "refused" : (error.code ?? "unknown"));
    });
  });
}

async function closeServer(server: Server): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    server.close((error) => {
      if (error !== undefined) {
        reject(error);
        return;
      }

      resolve();
    });
  });
}
