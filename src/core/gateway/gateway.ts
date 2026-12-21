import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import type { ResolvedCredentials } from "../config/credentials.ts";
import type { PiImPaths } from "../config/paths.ts";
import type { PiImConfig } from "../config/schema.ts";
import { type ResolvedJobsConfig, resolveJobsConfig } from "../config/schema.ts";
import type { ChannelAdapter } from "../contracts/channel.ts";
import type { InteractionAnswer, InteractionAnswerOutcome } from "../contracts/interaction.ts";
import { type InboundMessage, parseInboundMessage } from "../contracts/message.ts";
import type { StructuredReply } from "../contracts/reply.ts";
import { chatKeyOfTargetKey, deliveryTargetKey } from "../contracts/target.ts";
import type { ChannelToolContext, ChannelToolkitFactory } from "../contracts/tools.ts";
import { ControlError } from "../control/errors.ts";
import { resolveDeliveryTarget } from "../control/target.ts";
import type { Bot, ModelRef } from "../domain/bot.ts";
import type { PersonaPreset } from "../domain/persona.ts";
import { JobRunner } from "../jobs/runner.ts";
import { ScheduleService } from "../jobs/service.ts";
import type { RuntimeEvent } from "../runtime/events.ts";
import { readSessionMessages } from "../runtime/history.ts";
import type { PiRuntime } from "../runtime/runtime.ts";
import type { SessionHandle } from "../runtime/session-handle.ts";
import type { StateStore } from "../state/store.ts";
import type { SessionBinding, Turn } from "../state/types.ts";
import { persistBotModel, persistBotPersona, persistBotStreaming } from "./bot-config.ts";
import {
  type CommandServices,
  commandAllowed,
  executeCommand,
  isImmediateCommand,
  isKnownCommand,
  type ModelCatalog,
} from "./commands.ts";
import { GatewayError } from "./errors.ts";
import type { GatewayEvent, GatewayEventListener, TurnTerminalState } from "./events.ts";
import { type InboundAcceptance, InboundService } from "./inbound.ts";
import { buildPromptInput } from "./input.ts";
import { InteractionCoordinator } from "./interactions.ts";
import { createJobTool } from "./job-tool.ts";
import { errorReply } from "./replies.ts";
import { SessionRouter } from "./router.ts";
import { TurnScheduler } from "./scheduler.ts";
import {
  type BindSessionInput,
  bindingSummary,
  type SessionBindingSummary,
  type UnbindSessionInput,
} from "./session-binding.ts";
import { assertPiSessionFile } from "./session-file.ts";

export interface GatewayOptions {
  config: PiImConfig;
  state: StateStore;
  runtime: PiRuntime;
  personas: ReadonlyMap<string, PersonaPreset>;
  credentials: ResolvedCredentials;
  /** 配置文件与数据目录路径，供聊天内切换人格时写回配置。 */
  paths: PiImPaths;
  /** 定时任务的渠道适配器查找，缺省时任务无法投递。 */
  jobAdapterFor?: (botId: string) => ChannelAdapter | undefined;
  /** 渠道适配器查找，供聊天内切换流式时即时生效。 */
  adapterFor?: (botId: string) => ChannelAdapter | undefined;
  /** 定时任务配置，缺省时按 `runtime.jobs` 展开默认值。 */
  jobs?: ResolvedJobsConfig;
  /** 按渠道标识索引的工具集工厂，缺省时不注册渠道工具。 */
  channelToolkits?: ReadonlyMap<string, ChannelToolkitFactory>;
  now?: () => Date;
  startedAt?: string;
}

interface TurnOutcome {
  state: TurnTerminalState;
  error?: string;
}

/**
 * 网关：校验入站消息、持久化队列、路由会话并调度执行。
 * 启动时恢复状态库并把排队任务交回调度器。
 */
export class Gateway {
  readonly state: StateStore;
  readonly router: SessionRouter;
  readonly scheduler: TurnScheduler;
  readonly inbound: InboundService;
  readonly paths: PiImPaths;
  readonly schedule: ScheduleService;
  readonly jobRunner: JobRunner;
  readonly #runtime: PiRuntime;
  readonly #adapterFor: (botId: string) => ChannelAdapter | undefined;
  readonly #channelToolkits: ReadonlyMap<string, ChannelToolkitFactory>;
  readonly #bots = new Map<string, Bot>();
  readonly #personas: Map<string, PersonaPreset>;
  readonly #listeners = new Set<GatewayEventListener>();
  readonly #commands: CommandServices;
  readonly #interactions: InteractionCoordinator;
  readonly #immediate = new Set<Promise<void>>();
  readonly #abortRequests = new Set<string>();
  readonly #startedAt: string;
  readonly #jobsEnabled: boolean;
  #started = false;
  #scheduling = false;

  constructor(options: GatewayOptions) {
    this.#bots = new Map(options.config.bots.map((bot) => [bot.id, bot]));
    this.#personas = new Map(options.personas);
    validateBots(options.config.bots, options.personas, options.credentials);

    this.paths = options.paths;
    this.#runtime = options.runtime;
    this.state = options.state;
    this.#adapterFor = options.adapterFor ?? (() => undefined);
    this.#channelToolkits = options.channelToolkits ?? new Map();
    const jobsConfig = options.jobs ?? resolveJobsConfig(options.config.runtime);
    this.#jobsEnabled = jobsConfig.enabled;
    const now = options.now ?? (() => new Date());
    this.schedule = new ScheduleService({
      state: options.state,
      config: jobsConfig,
      bots: () => this.#bots,
      now,
    });
    this.router = new SessionRouter({
      runtime: options.runtime,
      state: options.state,
      personas: () => this.#personas,
      customTools: (bot, targetKey) => this.#customTools(bot, targetKey),
    });
    this.jobRunner = new JobRunner({
      state: options.state,
      config: jobsConfig,
      runtime: options.runtime,
      bots: () => this.#bots,
      personas: () => this.#personas,
      defaultWorkspace: options.paths.defaultWorkspace,
      adapterFor: options.jobAdapterFor ?? (() => undefined),
      now,
    });
    this.schedule.setExecutor({ runNow: (jobId) => this.jobRunner.runNow(jobId) });
    this.schedule.setChangeHook(() => this.jobRunner.wake());
    this.scheduler = new TurnScheduler({
      state: options.state,
      maxConcurrentTurns: options.config.runtime.maxConcurrentTurns,
      runTurn: (turn) => this.#runTurn(turn),
    });
    this.#startedAt = options.startedAt ?? new Date().toISOString();
    this.#commands = {
      state: options.state,
      router: this.router,
      schedule: this.schedule,
      config: options.config,
      startedAt: this.#startedAt,
      beginAbortRequest: (turnId) => {
        this.#abortRequests.add(turnId);
      },
      finishAbortRequest: (turnId) => {
        // abort 返回后回合可能已经结束，标记无需保留。
        if (this.state.turns.find(turnId)?.state !== "running") {
          this.#abortRequests.delete(turnId);
        }
      },
      personas: () => this.#personas,
      switchPersona: async (botId, personaId) => {
        const updated = await persistBotPersona({
          paths: this.paths,
          botId,
          personaId,
        });

        // 写盘成功后才更新内存，保证失败时仍沿用旧人格。
        this.#bots.set(updated.id, updated);

        return updated;
      },
      modelCatalog: () => this.#modelCatalog(),
      switchModel: async (botId, model) => {
        const updated = await persistBotModel({ paths: this.paths, botId, model });

        // 写盘成功后才更新内存，保证失败时仍沿用旧模型。
        this.#bots.set(updated.id, updated);

        return updated;
      },
      switchStreaming: async (botId, streaming) => await this.setBotStreaming(botId, streaming),
      deleteWorkspace: (chatKey) => {
        this.state.workspaces.delete(chatKey);
      },
      setWorkspace: async (chatKey, workspace) => {
        this.state.workspaces.upsert(chatKey, workspace);
      },
    };
    this.#interactions = new InteractionCoordinator({
      state: options.state,
      resolveHandle: (targetKey) => this.router.getHandle(targetKey),
      bots: this.#bots,
      emit: (event) => this.#emit(event),
    });
    this.inbound = new InboundService({
      bots: this.#bots,
      state: options.state,
      onAccepted: () => {
        // 调度未开启时只持久化，不领取任务。
        if (this.#scheduling) {
          this.scheduler.wake();
        }
      },
      isImmediate: (message) => this.#isImmediateCommand(message),
      onImmediate: (message, turnId) => {
        this.#trackImmediate(this.#runImmediate(message, turnId));
      },
      findPendingInteraction: (targetKey) => this.state.interactions.findPending(targetKey),
      answerInteraction: (message) => this.#interactions.answer(message),
    });
  }

  /**
   * 开始持久接收入站消息。恢复状态库但暂不调度，
   * 等渠道与投递就绪后再调用 `resumeScheduling()`。
   */
  start(options: { schedule?: boolean } = {}): void {
    if (this.#started) {
      return;
    }

    this.#started = true;
    this.state.recoverAfterRestart();

    if (options.schedule ?? true) {
      this.resumeScheduling();
    }
  }

  /** 唤醒调度器并开始领取排队任务。 */
  resumeScheduling(): void {
    if (!this.#started) {
      throw new GatewayError("网关尚未启动");
    }

    this.#scheduling = true;
    // 先恢复定时任务，再唤醒聊天队列。
    if (this.#jobsEnabled) {
      this.jobRunner.start();
    }
    this.scheduler.wake();
  }

  /**
   * 关闭入站接收与新任务领取，等待正在执行的任务结束。
   * 用于停止流程的中间阶段：渠道仍在，投递仍可完成。
   */
  async pause(): Promise<void> {
    this.#started = false;
    this.#scheduling = false;
    // 先停止定时任务调度并等待正在执行的轮次结束。
    await this.jobRunner.stop();
    // 再取消等待中的交互，否则扩展侧会挂住正在执行的回合。
    this.#interactions.cancelAll("网关停止");

    try {
      await this.scheduler.stop();
    } finally {
      await this.#drainImmediate();
    }
  }

  accept(raw: unknown): InboundAcceptance {
    if (!this.#started) {
      throw new GatewayError("网关尚未启动");
    }

    return this.inbound.accept(raw);
  }

  /** 核心定时任务工具与当前渠道工具集并列返回。 */
  #customTools(bot: Bot, targetKey: string): ToolDefinition[] {
    const tools: ToolDefinition[] = this.#jobsEnabled
      ? [createJobTool(this.schedule, targetKey)]
      : [];
    const factory = this.#channelToolkits.get(bot.channel);

    if (factory === undefined) {
      return tools;
    }

    const chatKey = chatKeyOfTargetKey(targetKey);
    const context: ChannelToolContext = {
      bot,
      targetKey,
      chatKey,
      listChatBindings: () =>
        this.state.bindings
          .list()
          .filter((binding) => chatKeyOfTargetKey(binding.targetKey) === chatKey),
      readSessionMessages: (sessionFile) => readSessionMessages(sessionFile),
    };

    return [...tools, ...factory().createTools(context)];
  }

  /**
   * 模型目录：全部读本机已加载的模型定义，
   * 不在命令路径上发起网络可用性刷新，避免聊天回复被供应商请求阻塞。
   */
  async #modelCatalog(): Promise<ModelCatalog> {
    const modelRuntime = this.#runtime.modelRuntime;
    const snapshot = modelRuntime.getAvailableSnapshot();

    return {
      available: (snapshot.length > 0 ? snapshot : modelRuntime.getModels()).map(toModelRef),
      credentialsConfigured: snapshot.length > 0,
      registered: modelRuntime.getModels().map(toModelRef),
      providers: modelRuntime.getProviders().map((provider) => provider.id),
    };
  }

  hasBot(id: string): boolean {
    return this.#bots.has(id);
  }

  /** 读取当前内存中的 Bot 定义，未加入时返回 undefined。 */
  getBot(id: string): Bot | undefined {
    return this.#bots.get(id);
  }

  /** 运行期加入配置文件中的新 Bot。 */
  addBot(bot: Bot, persona: PersonaPreset): void {
    if (this.#bots.has(bot.id)) throw new GatewayError(`Bot 已存在：${bot.id}`);

    if (persona.id !== bot.personaId) {
      throw new GatewayError(`Bot ${bot.id} 引用的人格与传入人格不一致：${persona.id}`);
    }

    this.#personas.set(persona.id, persona);
    this.#bots.set(bot.id, bot);
  }

  /** 用配置文件中的定义替换已加入的 Bot，保持一致的人格校验。 */
  replaceBot(bot: Bot, persona: PersonaPreset): void {
    if (!this.#bots.has(bot.id)) throw new GatewayError(`Bot 未加入：${bot.id}`);

    if (persona.id !== bot.personaId) {
      throw new GatewayError(`Bot ${bot.id} 引用的人格与传入人格不一致：${persona.id}`);
    }

    this.#personas.set(persona.id, persona);
    this.#bots.set(bot.id, bot);
  }

  addPersona(persona: PersonaPreset): void {
    this.#personas.set(persona.id, persona);
  }

  /**
   * 切换 Bot 的流式回复：先写配置文件，成功后更新内存并对运行中的渠道就地生效。
   * 已投入的回合沿用原有发送方式，新回合按新能力选择。
   */
  async setBotStreaming(botId: string, streaming: boolean): Promise<Bot> {
    const updated = await persistBotStreaming({ paths: this.paths, botId, streaming });

    this.#bots.set(updated.id, updated);
    this.#adapterFor(updated.id)?.setStreaming?.(streaming);

    return updated;
  }

  /** 卡片按钮回答：交给交互协调器校验并结算。 */
  answerInteraction(answer: InteractionAnswer): InteractionAnswerOutcome {
    return this.#interactions.answerInteraction(answer);
  }

  /**
   * 把一个聊天绑定到已有会话文件。人格按 Bot 当前默认人格写入快照，
   * 写库成功后释放该目标键的缓存，使下一条消息重新打开会话。
   */
  async bindSession(input: BindSessionInput): Promise<SessionBindingSummary> {
    const bot = this.#requireEnabledBot(input.botId);

    if (!input.sessionFile.startsWith("/")) {
      throw new ControlError(400, `会话文件必须是绝对路径：${input.sessionFile}`);
    }

    const target = resolveDeliveryTarget({
      bots: [...this.#bots.values()],
      bindings: this.state.bindings.list(),
      request: input,
    });
    const targetKey = deliveryTargetKey(target);

    await assertPiSessionFile(input.sessionFile);

    const existing = this.state.bindings.findByTargetKey(targetKey);

    if (existing !== undefined) {
      if (existing.sessionFile !== input.sessionFile) {
        throw new ControlError(409, `目标已绑定其他会话文件：${targetKey}`);
      }

      return this.#summaryWithWorkspace(existing, targetKey);
    }

    const occupied = this.state.bindings
      .list()
      .find((binding) => binding.sessionFile === input.sessionFile);

    if (occupied !== undefined) {
      throw new ControlError(409, `会话文件已绑定其他聊天：${occupied.targetKey}`);
    }

    const persona = this.#personas.get(bot.personaId);

    if (persona === undefined) {
      throw new GatewayError(`PersonaPreset 不存在：${bot.personaId}`);
    }

    const binding = this.state.transaction(() =>
      this.state.bindings.upsert({
        targetKey,
        botId: bot.id,
        channel: target.channel,
        tenantOrDomain: target.tenantOrDomain,
        chatId: target.chatId,
        ...(target.threadId === undefined ? {} : { threadId: target.threadId }),
        sessionFile: input.sessionFile,
        personaId: persona.id,
        personaSnapshot: persona.systemPrompt,
        personaDefinition: JSON.stringify(persona),
      }),
    );

    this.router.evict(targetKey);

    return this.#summaryWithWorkspace(binding, targetKey);
  }

  /** 绑定摘要附带生效工作区，供控制接口与 CLI 展示。 */
  #summaryWithWorkspace(binding: SessionBinding, targetKey: string): SessionBindingSummary {
    const bot = this.#bots.get(binding.botId);
    const workspace =
      this.state.workspaces.findByChatKey(chatKeyOfTargetKey(targetKey))?.workspace ??
      bot?.workspace;

    return bindingSummary(binding, workspace);
  }

  /** 解除目标键的会话绑定并释放缓存。绑定不存在时返回 404。 */
  unbindSession(input: UnbindSessionInput): SessionBindingSummary {
    this.#requireEnabledBot(input.botId);

    const target = resolveDeliveryTarget({
      bots: [...this.#bots.values()],
      bindings: this.state.bindings.list(),
      request: input,
    });
    const targetKey = deliveryTargetKey(target);
    const binding = this.state.bindings.findByTargetKey(targetKey);

    if (binding === undefined) {
      throw new ControlError(404, `会话绑定不存在：${targetKey}`);
    }

    const bot = this.#bots.get(binding.botId);
    const workspace =
      this.state.workspaces.findByChatKey(chatKeyOfTargetKey(targetKey))?.workspace ??
      bot?.workspace;

    this.state.transaction(() => {
      if (!this.state.bindings.delete(targetKey)) {
        throw new GatewayError(`会话绑定删除失败：${targetKey}`);
      }
    });

    this.router.evict(targetKey);

    return bindingSummary(binding, workspace);
  }

  #requireEnabledBot(botId: string): Bot {
    const bot = this.#bots.get(botId);

    if (bot === undefined) {
      throw new ControlError(404, `Bot 不存在：${botId}`);
    }

    if (!bot.enabled) {
      throw new ControlError(409, `Bot 已停用：${bot.id}`);
    }

    return bot;
  }

  subscribe(listener: GatewayEventListener): () => void {
    this.#listeners.add(listener);

    return () => {
      this.#listeners.delete(listener);
    };
  }

  session(targetKey: string): SessionHandle | undefined {
    return this.router.getHandle(targetKey);
  }

  async drain(): Promise<void> {
    await this.#drainImmediate();
    await this.scheduler.drain();
    await this.jobRunner.drain();
    await this.#drainImmediate();
  }

  async #drainImmediate(): Promise<void> {
    while (this.#immediate.size > 0) {
      await Promise.all(this.#immediate);
    }
  }

  async stop(): Promise<void> {
    try {
      await this.pause();
    } finally {
      this.router.dispose();
      this.#listeners.clear();
      this.#started = false;
      this.#scheduling = false;
    }
  }

  /**
   * 执行一个任务。终态写入只在这里发生一次，
   * 状态库写入失败向上抛出，不进入业务失败分支。
   */
  async #runTurn(turn: Turn): Promise<void> {
    this.#emit({
      type: "turn_started",
      turnId: turn.id,
      targetKey: turn.targetKey,
      botId: turn.botId,
    });

    let outcome: TurnOutcome;

    try {
      outcome = await this.#executeTurn(turn);
    } catch (error) {
      outcome = { state: "failed", error: errorMessageOf(error) };
    } finally {
      this.#abortRequests.delete(turn.id);
    }

    this.state.turns.updateState(
      turn.id,
      outcome.state,
      outcome.error === undefined ? {} : { error: outcome.error },
    );
    this.#emit({
      type: "turn_finished",
      turnId: turn.id,
      targetKey: turn.targetKey,
      state: outcome.state,
      ...(outcome.error === undefined ? {} : { error: outcome.error }),
    });
  }

  /** 准备输入、路由会话并提交执行，返回本次任务的终态。 */
  async #executeTurn(turn: Turn): Promise<TurnOutcome> {
    const message = decodeTurnPayload(turn);

    if (deliveryTargetKey(message.target) !== turn.targetKey) {
      throw new GatewayError(`Turn 目标键与入站消息不一致：${turn.id}`);
    }

    const bot = this.#bots.get(turn.botId);
    if (bot === undefined) {
      throw new GatewayError(`Bot 不存在：${turn.botId}`);
    }

    if (message.trigger.kind === "command") {
      return this.#executeCommandTurn(turn, bot, message, message.trigger.command);
    }

    // 先准备输入，避免缺失图片等输入错误创建空会话绑定。
    const input = await buildPromptInput(message);

    // 未经网关处理的斜杠文本不得交给 Pi 扩展当终端命令执行。
    if (input.text.trimStart().startsWith("/")) {
      return this.#replyInTurn(turn, "无法识别的命令。发送 /help 查看可用命令。");
    }

    const handle = await this.router.resolve(bot, message);
    if (this.#abortRequests.delete(turn.id)) {
      return { state: "cancelled" };
    }

    let aborted = false;
    let runtimeError: string | undefined;

    const unsubscribe = handle.subscribe((event) => {
      this.#emit({
        type: "turn_event",
        turnId: turn.id,
        targetKey: turn.targetKey,
        event,
      });

      this.#forwardInteractionEvent(turn, bot, message, handle, event);

      if (event.type === "error") {
        runtimeError = event.message;
      }

      if (event.type === "settled" && event.aborted) {
        aborted = true;
      }
    });

    let submitError: string | undefined;

    try {
      await handle.submit(input.text, input.images);
    } catch (error) {
      submitError = errorMessageOf(error);
    } finally {
      unsubscribe();
    }

    if (this.#abortRequests.delete(turn.id) || aborted) {
      return { state: "cancelled" };
    }

    if (submitError !== undefined) {
      return { state: "failed", error: submitError };
    }

    if (runtimeError !== undefined) {
      return { state: "failed", error: runtimeError };
    }

    return { state: "succeeded" };
  }

  /** 把运行时交互事件转成聊天提问、提示与状态库写入。 */
  #forwardInteractionEvent(
    turn: Turn,
    bot: Bot,
    message: InboundMessage,
    handle: SessionHandle,
    event: RuntimeEvent,
  ): void {
    if (event.type === "interaction_request") {
      this.#interactions.onRequest(
        {
          botId: bot.id,
          targetKey: turn.targetKey,
          conversationType: message.conversation.type,
          turnId: turn.id,
          ...(message.messageId === undefined ? {} : { replyToMessageId: message.messageId }),
        },
        handle,
        event,
      );
      return;
    }

    if (event.type === "interaction_settled") {
      this.#interactions.onSettled(
        { botId: bot.id, targetKey: turn.targetKey, turnId: turn.id },
        event,
      );
      return;
    }

    if (event.type === "notice") {
      this.#emit({
        type: "notice",
        botId: bot.id,
        targetKey: turn.targetKey,
        target: message.target,
        content: {
          kind: "text",
          text: event.level === "info" ? event.message : `[${event.level}] ${event.message}`,
        },
        turnId: turn.id,
        ...(message.messageId === undefined ? {} : { replyToMessageId: message.messageId }),
      });
    }
  }

  /** 在回合内直接返回文本，不创建会话也不调用模型。 */
  #replyInTurn(turn: Turn, text: string): TurnOutcome {
    this.#emit({
      type: "turn_event",
      turnId: turn.id,
      targetKey: turn.targetKey,
      event: { type: "text_delta", delta: text },
    });

    return { state: "succeeded" };
  }

  async #executeCommandTurn(
    turn: Turn,
    bot: Bot,
    message: InboundMessage,
    command: string,
  ): Promise<TurnOutcome> {
    const senderId = message.sender.id;

    if (!isKnownCommand(command)) {
      return this.#replyStructured(
        turn,
        errorReply({
          title: "未知命令",
          fields: [{ label: "输入", value: command }],
          sections: [{ markdown: "发送 /help 查看可用命令。" }],
        }),
      );
    }

    if (!commandAllowed(bot, senderId, command)) {
      return this.#replyStructured(
        turn,
        errorReply({
          title: "命令未授权",
          fields: [{ label: "命令", value: command }],
        }),
      );
    }

    try {
      const reply = await executeCommand(this.#commands, bot, message, command);

      return this.#replyStructured(turn, reply);
    } catch (error) {
      return { state: "failed", error: errorMessageOf(error) };
    }
  }

  /** 立即执行的命令：不排队，直接操作当前活跃会话。 */
  #isImmediateCommand(message: InboundMessage): boolean {
    const trigger = message.trigger;

    if (trigger.kind !== "command") {
      return false;
    }

    const bot = this.#bots.get(message.target.botId);

    if (bot === undefined) {
      return false;
    }

    return (
      isKnownCommand(trigger.command) &&
      isImmediateCommand(trigger.command) &&
      commandAllowed(bot, message.sender.id, trigger.command)
    );
  }

  /** 命令回合的结构化回复：投递层按渠道能力渲染后发送。 */
  #replyStructured(turn: Turn, reply: StructuredReply): TurnOutcome {
    this.#emit({
      type: "turn_reply",
      turnId: turn.id,
      targetKey: turn.targetKey,
      botId: turn.botId,
      reply,
    });

    return { state: "succeeded" };
  }

  #trackImmediate(task: Promise<void>): void {
    this.#immediate.add(task);
    void task.then(
      () => {
        this.#immediate.delete(task);
      },
      () => {
        // 失败保留在集合中，drain 会直接重新抛出。
      },
    );
  }

  /** 执行立即命令并发送回复，不进入串行队列。 */
  async #runImmediate(message: InboundMessage, turnId: string): Promise<void> {
    const bot = this.#bots.get(message.target.botId);
    const command = message.trigger.kind === "command" ? message.trigger.command : undefined;

    if (bot === undefined || command === undefined || !isKnownCommand(command)) {
      return;
    }

    let reply: StructuredReply;

    try {
      reply = await executeCommand(this.#commands, bot, message, command);
    } catch (error) {
      reply = errorReply({
        title: "命令执行失败",
        fields: [{ label: "命令", value: command }],
        sections: [{ markdown: errorMessageOf(error) }],
      });
    }

    this.#emit({
      type: "notice",
      botId: bot.id,
      targetKey: deliveryTargetKey(message.target),
      target: message.target,
      content: { kind: "reply", reply },
      turnId,
      ...(message.messageId === undefined ? {} : { replyToMessageId: message.messageId }),
    });
  }

  #emit(event: GatewayEvent): void {
    for (const listener of this.#listeners) {
      listener(event);
    }
  }
}

function decodeTurnPayload(turn: Turn): ReturnType<typeof parseInboundMessage> {
  if (turn.payloadJson === undefined) {
    throw new GatewayError(`Turn 缺少入站消息负载：${turn.id}`);
  }

  return parseInboundMessage(JSON.parse(turn.payloadJson));
}

function errorMessageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function toModelRef(model: { provider: string; id: string }): ModelRef {
  return { provider: model.provider, id: model.id };
}

function validateBots(
  bots: readonly Bot[],
  personas: ReadonlyMap<string, PersonaPreset>,
  credentials: ResolvedCredentials,
): void {
  const problems: string[] = [];

  for (const bot of bots) {
    if (!personas.has(bot.personaId)) {
      problems.push(`Bot ${bot.id} 引用了不存在的人格 ${bot.personaId}`);
    }

    if (credentials[bot.credentialRef] === undefined) {
      problems.push(`Bot ${bot.id} 引用了不存在的凭据 ${bot.credentialRef}`);
    }
  }

  if (problems.length > 0) {
    throw new GatewayError("网关配置校验失败", problems);
  }
}
