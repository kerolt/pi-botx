import { ChannelError, type ChannelErrorKind } from "../channel/errors.ts";
import type { ChannelManager, ChannelRuntimeStatus } from "../channel/manager.ts";
import type { ResolvedCredentials } from "../config/credentials.ts";
import { type PiImConfig, resolveLifecycleConfig } from "../config/schema.ts";
import type { ChannelProbeResult } from "../contracts/channel.ts";
import { assertOutboundSupported } from "../contracts/channel.ts";
import type { DeliveryReceipt } from "../contracts/delivery.ts";
import { chatKeyOfTargetKey } from "../contracts/target.ts";
import type { Bot } from "../domain/bot.ts";
import type { PersonaPreset } from "../domain/persona.ts";
import type { Gateway } from "../gateway/gateway.ts";
import type { SessionBindingSummary } from "../gateway/session-binding.ts";
import { JobError } from "../jobs/schedule.ts";
import type { StateStore } from "../state/store.ts";
import {
  type JobCounts,
  type ScheduledJob,
  type ScheduledJobRun,
  TURN_STATES,
  type TurnResolutionAction,
  type TurnState,
} from "../state/types.ts";
import { ControlError } from "./errors.ts";
import { type CreateJobBody, parseModel, toJobPatch, type UpdateJobBody } from "./jobs.ts";
import {
  assertAttachmentsReadable,
  buildSendMessage,
  type SendBody,
  type SendResponse,
} from "./send.ts";
import type { BindSessionBody, UnbindSessionBody } from "./sessions.ts";
import { resolveDeliveryTarget } from "./target.ts";
import type {
  BotDetail,
  BotSummary,
  ChannelStatus,
  LifecycleStatus,
  PersonaSummary,
  ReloadResult,
  ResolveUnknownResult,
  SessionSummary,
  StatusResponse,
  UnknownTurnSummary,
} from "./types.ts";

export interface ControlServiceOptions {
  config: PiImConfig;
  personas: ReadonlyMap<string, PersonaPreset>;
  credentials: ResolvedCredentials;
  state: StateStore;
  gateway: Gateway;
  channelManager?: ChannelManager;
  reload?: () => Promise<ReloadResult>;
  startedAt?: string;
}

/**
 * 控制应用服务。传输层只负责解析请求与序列化响应，
 * HTTP 与未来的 Web 传输共用这一组只读方法。
 */
export class ControlService {
  #config: PiImConfig;
  #personas: ReadonlyMap<string, PersonaPreset>;
  #credentials: ResolvedCredentials;
  readonly #state: StateStore;
  readonly #gateway: Gateway;
  readonly #channelManager: ChannelManager | undefined;
  readonly #startedAt: string;
  readonly #reload: (() => Promise<ReloadResult>) | undefined;

  constructor(options: ControlServiceOptions) {
    this.#config = options.config;
    this.#personas = options.personas;
    this.#credentials = options.credentials;
    this.#state = options.state;
    this.#gateway = options.gateway;
    this.#channelManager = options.channelManager;
    this.#startedAt = options.startedAt ?? new Date().toISOString();
    this.#reload = options.reload;
  }

  /**
   * 把重载后的快照合入控制服务：已有 Bot 用新定义替换，
   * 不在快照中的 Bot 保持原样。
   */
  replaceSnapshot(
    config: PiImConfig,
    personas: ReadonlyMap<string, PersonaPreset>,
    credentials: ResolvedCredentials,
  ): void {
    const existing = new Set(this.#config.bots.map((bot) => bot.id));
    const incoming = new Map(config.bots.map((bot) => [bot.id, bot]));
    const bots = this.#config.bots.map((bot) => incoming.get(bot.id) ?? bot);

    for (const bot of config.bots) {
      if (!existing.has(bot.id)) bots.push(bot);
    }

    const mergedPersonas = new Map(this.#personas);
    for (const [id, persona] of personas) mergedPersonas.set(id, persona);

    // 运行期重载同步刷新 lifecycle 配置，保留需重启生效的运行时项。
    const runtime = { ...this.#config.runtime };
    if (config.runtime.lifecycle === undefined) {
      delete runtime.lifecycle;
    } else {
      runtime.lifecycle = config.runtime.lifecycle;
    }

    this.#config = { ...this.#config, runtime, bots };
    this.#personas = mergedPersonas;
    this.#credentials = { ...this.#credentials, ...credentials };
  }

  async reload(): Promise<ReloadResult> {
    if (this.#reload === undefined) throw new ControlError(409, "控制服务不支持运行期重载");
    return this.#reload();
  }

  status(): StatusResponse {
    const counts = {} as Record<TurnState, number>;
    for (const state of TURN_STATES) {
      counts[state] = this.#state.turns.countByState(state);
    }

    return {
      gateway: {
        pid: process.pid,
        startedAt: this.#startedAt,
        uptimeSeconds: Math.max(0, Math.floor((Date.now() - Date.parse(this.#startedAt)) / 1000)),
      },
      channels: this.#channels(),
      queue: counts,
      database: this.#state.info(),
      sessions: { bindings: this.#state.bindings.list().length },
      jobs: this.#state.scheduledJobs.counts(),
      lifecycle: this.#lifecycleStatus(),
    };
  }

  #lifecycleStatus(): LifecycleStatus {
    const lifecycle = resolveLifecycleConfig(this.#config.runtime);
    const last = this.#state.lifecycleEvents.latest();

    return {
      notifyOnExit: lifecycle.notifyOnExit,
      notifyOnStart: lifecycle.notifyOnStart,
      cooldownSeconds: lifecycle.cooldownSeconds,
      ...(last === undefined
        ? {}
        : {
            lastEvent: {
              kind: last.kind,
              reason: last.reason,
              occurredAt: last.occurredAt,
              decision: last.decision,
              targetCount: last.targetCount,
              deliveredCount: last.deliveredCount,
              failedCount: last.failedCount,
              unknownCount: last.unknownCount,
            },
          }),
    };
  }

  /** 定时任务列表。CLI 由本机用户执行，不再区分发送者。 */
  listJobs(): ScheduledJob[] {
    return this.#gateway.schedule.list();
  }

  getJob(id: string): ScheduledJob {
    return this.#requireJob(id);
  }

  listJobRuns(id: string): ScheduledJobRun[] {
    this.#requireJob(id);

    return this.#gateway.schedule.runs(id);
  }

  createJob(body: CreateJobBody): ScheduledJob {
    const target = resolveDeliveryTarget({
      bots: this.#config.bots,
      bindings: this.#state.bindings.list(),
      request: body,
    });

    return this.#jobCall(() =>
      this.#gateway.schedule.create({
        botId: target.botId,
        tenantOrDomain: target.tenantOrDomain,
        chatId: target.chatId,
        ...(target.threadId === undefined ? {} : { threadId: target.threadId }),
        creatorId: "cli",
        creatorName: "CLI",
        title: body.title,
        kind: body.kind,
        ...(body.prompt === undefined ? {} : { prompt: body.prompt }),
        ...(body.command === undefined ? {} : { command: body.command }),
        ...(body.model === undefined ? {} : { model: parseModel(body.model) }),
        expression: body.expression,
        ...(body.timezone === undefined ? {} : { timezone: body.timezone }),
        ...(body.catchUpMinutes === undefined ? {} : { catchUpMinutes: body.catchUpMinutes }),
        ...(body.delivery === undefined ? {} : { delivery: body.delivery }),
      }),
    );
  }

  updateJob(id: string, body: UpdateJobBody): ScheduledJob {
    this.#requireJob(id);

    return this.#jobCall(() => this.#gateway.schedule.update(id, toJobPatch(body)));
  }

  removeJob(id: string): { id: string } {
    this.#requireJob(id);
    this.#jobCall(() => this.#gateway.schedule.remove(id));

    return { id };
  }

  pauseJob(id: string): ScheduledJob {
    this.#requireJob(id);

    return this.#jobCall(() => this.#gateway.schedule.pause(id));
  }

  resumeJob(id: string): ScheduledJob {
    this.#requireJob(id);

    return this.#jobCall(() => this.#gateway.schedule.resume(id));
  }

  async runJob(id: string): Promise<ScheduledJobRun> {
    this.#requireJob(id);

    try {
      return await this.#gateway.schedule.runNow(id);
    } catch (error) {
      if (error instanceof JobError) {
        throw new ControlError(400, error.message);
      }

      throw error;
    }
  }

  jobCounts(): JobCounts {
    return this.#state.scheduledJobs.counts();
  }

  #requireJob(id: string): ScheduledJob {
    const job = this.#gateway.schedule.find(id);

    if (job === undefined) {
      throw new ControlError(404, `定时任务不存在：${id}`);
    }

    return job;
  }

  /** 任务校验失败按请求错误返回，其他错误向上抛出。 */
  #jobCall<T>(work: () => T): T {
    try {
      return work();
    } catch (error) {
      if (error instanceof JobError) {
        throw new ControlError(400, error.message);
      }

      throw error;
    }
  }

  listBots(): BotSummary[] {
    return this.#config.bots.map((bot) => botSummary(bot, this.#credentials));
  }

  /** 运行期连接一个 Bot 的渠道。 */
  async connectBot(id: string): Promise<ChannelRuntimeStatus> {
    return this.#channelCall(() => this.#requireChannelManager().connect(id));
  }

  /** 断开一个 Bot 的渠道；未连接时幂等返回未连接状态。 */
  async disconnectBot(id: string): Promise<ChannelRuntimeStatus> {
    return this.#channelCall(() => this.#requireChannelManager().disconnect(id));
  }

  /** 用真实凭据与网络检查 Bot 连接，失败返回 502。 */
  async testBot(id: string): Promise<ChannelProbeResult> {
    return this.#channelCall(() => this.#requireChannelManager().probe(id));
  }

  /** 切换 Bot 的流式回复：写配置并对运行中的渠道即时生效。 */
  async setBotStreaming(id: string, streaming: boolean): Promise<BotDetail> {
    if (!this.#config.bots.some((bot) => bot.id === id)) {
      throw new ControlError(404, `Bot 不存在：${id}`);
    }

    const updated = await this.#gateway.setBotStreaming(id, streaming);

    this.#config = {
      ...this.#config,
      bots: this.#config.bots.map((bot) => (bot.id === id ? updated : bot)),
    };

    return this.getBot(id);
  }

  getBot(id: string): BotDetail {
    const bot = this.#config.bots.find((candidate) => candidate.id === id);

    if (bot === undefined) {
      throw new ControlError(404, `Bot 不存在：${id}`);
    }

    return {
      ...botSummary(bot, this.#credentials),
      workspace: bot.workspace,
      busyStrategy: bot.busyStrategy,
      ...(bot.cards === undefined ? {} : { cards: bot.cards }),
      ...(bot.streaming === undefined ? {} : { streaming: bot.streaming }),
      access: bot.access,
    };
  }

  listPersonas(): PersonaSummary[] {
    return [...this.#personas.values()].map((persona) => ({
      id: persona.id,
      name: persona.name,
      ...(persona.description === undefined ? {} : { description: persona.description }),
    }));
  }

  getPersona(id: string): PersonaPreset {
    const persona = this.#personas.get(id);

    if (persona === undefined) {
      throw new ControlError(404, `PersonaPreset 不存在：${id}`);
    }

    return persona;
  }

  listSessions(): SessionSummary[] {
    return this.#state.bindings.list().map((binding) => ({
      targetKey: binding.targetKey,
      botId: binding.botId,
      channel: binding.channel,
      tenantOrDomain: binding.tenantOrDomain,
      chatId: binding.chatId,
      ...(binding.threadId === undefined ? {} : { threadId: binding.threadId }),
      personaId: binding.personaId,
      sessionFile: binding.sessionFile,
      workspace:
        this.#state.workspaces.findByChatKey(chatKeyOfTargetKey(binding.targetKey))?.workspace ??
        this.#config.bots.find((bot) => bot.id === binding.botId)?.workspace ??
        "",
      createdAt: binding.createdAt,
      updatedAt: binding.updatedAt,
    }));
  }

  listUnknownTurns(): UnknownTurnSummary[] {
    return this.#state.turns.listByState("unknown").map((turn) => ({
      id: turn.id,
      botId: turn.botId,
      eventId: turn.eventId,
      targetKey: turn.targetKey,
      createdAt: turn.createdAt,
      updatedAt: turn.updatedAt,
      ...(turn.error === undefined ? {} : { error: turn.error }),
    }));
  }

  resolveUnknown(id: string, action: TurnResolutionAction): ResolveUnknownResult {
    const turn = this.#state.turns.find(id);

    if (turn === undefined) {
      throw new ControlError(404, `Turn 不存在：${id}`);
    }

    if (turn.state !== "unknown") {
      throw new ControlError(409, `Turn 不是 unknown 状态：${id}`);
    }

    const resolved = this.#state.turns.resolveUnknown(id, action);
    this.#gateway.scheduler.wake();

    return { id: resolved.id, state: resolved.state, targetKey: resolved.targetKey };
  }

  /** 绑定已有 Pi 会话文件；校验与落库由网关完成。 */
  bindSession(request: BindSessionBody): Promise<SessionBindingSummary> {
    return this.#gateway.bindSession(request);
  }

  /** 解除会话绑定。 */
  unbindSession(request: UnbindSessionBody): SessionBindingSummary {
    return this.#gateway.unbindSession(request);
  }

  /**
   * 主动投递：使用运行中进程的真实渠道适配器发送，
   * 不创建 Turn，也不写投递回执。
   */
  async send(request: SendBody): Promise<SendResponse> {
    const bot = this.#config.bots.find((candidate) => candidate.id === request.botId);

    if (bot === undefined) {
      throw new ControlError(404, `Bot 不存在：${request.botId}`);
    }

    if (!bot.enabled) {
      throw new ControlError(409, `Bot 已停用：${bot.id}，请先启用后再发送`);
    }

    const adapter = this.#channelManager?.adapterFor(bot.id);

    if (adapter === undefined) {
      throw new ControlError(409, `Bot ${bot.id} 的渠道未连接，请先启动服务`);
    }

    const target = resolveDeliveryTarget({
      bots: this.#config.bots,
      bindings: this.#state.bindings.list(),
      request,
    });

    await assertAttachmentsReadable(request.attachments ?? []);

    const message = buildSendMessage({ request, target, capabilities: adapter.capabilities });
    assertOutboundSupported(message, adapter.capabilities);

    const receipt = await adapter.send(message);

    if (receipt.status !== "delivered") {
      throw new ControlError(502, receiptMessage(receipt));
    }

    if (receipt.platformMessageId === undefined) {
      throw new ControlError(502, "渠道未返回消息 ID");
    }

    return { messageId: receipt.platformMessageId, target };
  }

  #channels(): ChannelStatus[] {
    return this.#channelManager?.statuses() ?? [];
  }

  #requireChannelManager(): ChannelManager {
    if (this.#channelManager === undefined) {
      throw new ControlError(409, "渠道管理器未启动");
    }

    return this.#channelManager;
  }

  /** 渠道层的业务错误按类别映射为 HTTP 状态。 */
  async #channelCall<T>(work: () => Promise<T>): Promise<T> {
    try {
      return await work();
    } catch (error) {
      if (error instanceof ChannelError) {
        throw new ControlError(channelStatusOf(error.kind), error.message);
      }

      throw error;
    }
  }
}

function botSummary(bot: Bot, credentials: ResolvedCredentials): BotSummary {
  return {
    id: bot.id,
    name: bot.name,
    channel: bot.channel,
    enabled: bot.enabled,
    personaId: bot.personaId,
    credentialRef: bot.credentialRef,
    hasCredential: credentials[bot.credentialRef] !== undefined,
    ...(bot.model === undefined ? {} : { model: bot.model }),
  };
}

function receiptMessage(receipt: DeliveryReceipt): string {
  const detail = receipt.status === "delivered" ? undefined : receipt.error?.message;
  const prefix = receipt.status === "unknown" ? "投递结果未知" : "投递失败";

  return detail === undefined ? prefix : `${prefix}：${detail}`;
}

/** 渠道错误类别到 HTTP 状态的映射。 */
function channelStatusOf(kind: ChannelErrorKind): number {
  switch (kind) {
    case "not_found":
      return 404;
    case "conflict":
      return 409;
    case "upstream":
      return 502;
  }
}
