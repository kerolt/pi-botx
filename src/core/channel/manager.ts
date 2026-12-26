import type { ResolvedCredentials } from "../config/credentials.ts";
import type {
  ChannelAdapter,
  ChannelAdapterFactory,
  ChannelCommandPanelReport,
  ChannelCommandSpec,
  ChannelConnectionState,
  ChannelCredentials,
  ChannelProbeResult,
  InboundMessage,
  InteractionAnswer,
  InteractionAnswerOutcome,
} from "../contracts/index.ts";
import type { Bot } from "../domain/bot.ts";
import type { ChannelConnectionControl } from "../network/index.ts";
import { ChannelError } from "./errors.ts";

export interface ChannelManagerOptions {
  bots: readonly Bot[];
  credentials: ResolvedCredentials;
  /** 静态渠道注册表，按渠道标识查找工厂。 */
  registry: ReadonlyMap<string, ChannelAdapterFactory>;
  onInboundMessage: (message: InboundMessage) => Promise<void>;
  onInteractionAnswer: (answer: InteractionAnswer) => Promise<InteractionAnswerOutcome>;
  /** 渠道原生命令面板要展示的命令；为空时不同步。 */
  commands?: readonly ChannelCommandSpec[];
}

/** 渠道运行状态，控制接口与状态输出使用。 */
export interface ChannelRuntimeStatus {
  botId: string;
  channel: string;
  state: ChannelConnectionState;
  noticeSupported: boolean;
  detail?: string;
  /** 最近一次成功的面板对账结果。 */
  commands?: ChannelCommandPanelReport;
  /** 最近一次面板同步失败的原因。 */
  commandPanelError?: string;
  updatedAt: string;
}

/**
 * 按静态工厂与启用的 Bot 创建渠道适配器，汇总真实连接状态。
 * 同一进程内每个 Bot 最多一个适配器。
 */
export class ChannelManager implements ChannelConnectionControl {
  readonly #options: ChannelManagerOptions;
  readonly #bots = new Map<string, Bot>();
  #credentials: ResolvedCredentials;
  readonly #registry: ReadonlyMap<string, ChannelAdapterFactory>;
  readonly #adapters = new Map<string, ChannelAdapter>();
  /** 每个 Bot 最近一次面板同步结果，键在适配器建立后写入。 */
  readonly #panels = new Map<string, PanelState>();
  #started = false;

  constructor(options: ChannelManagerOptions) {
    this.#options = options;
    this.#credentials = options.credentials;
    this.#registry = options.registry;
    for (const bot of options.bots) this.#bots.set(bot.id, bot);
  }

  get size(): number {
    return this.#adapters.size;
  }

  adapterFor(botId: string): ChannelAdapter | undefined {
    return this.#adapters.get(botId);
  }

  /** 即时切换某个 Bot 的流式能力，该 Bot 尚未连接时忽略。 */
  setStreaming(botId: string, enabled: boolean): void {
    this.#adapters.get(botId)?.setStreaming?.(enabled);
  }

  async start(): Promise<void> {
    if (this.#started) {
      return;
    }

    this.#started = true;

    try {
      for (const bot of this.#bots.values()) {
        if (!bot.enabled) {
          continue;
        }

        const factory = this.#registry.get(bot.channel);
        if (factory === undefined) {
          continue;
        }

        const credentials = this.#credentials[bot.credentialRef];
        if (credentials === undefined) {
          throw new ChannelError(`Bot ${bot.id} 缺少凭据：${bot.credentialRef}`);
        }

        const adapter = factory.create(bot, credentials);
        await this.#activate(bot, credentials, adapter);
      }
    } catch (error) {
      await this.stop();
      throw error;
    }
  }

  /** 启动适配器并在连接成功后同步原生命令面板。 */
  async #activate(
    bot: Bot,
    credentials: ChannelCredentials,
    adapter: ChannelAdapter,
  ): Promise<void> {
    await adapter.start({
      bot,
      credentials,
      onInboundMessage: this.#options.onInboundMessage,
      onInteractionAnswer: this.#options.onInteractionAnswer,
    });
    this.#adapters.set(bot.id, adapter);
    await this.#publishCommands(bot, adapter);
  }

  /** 面板同步为尽力而为：失败只记录，不改变连接状态。 */
  async #publishCommands(bot: Bot, adapter: ChannelAdapter): Promise<void> {
    const commands = this.#options.commands ?? [];

    if (adapter.syncCommands === undefined || commands.length === 0) {
      return;
    }

    try {
      this.#panels.set(bot.id, { report: await adapter.syncCommands(commands) });
    } catch (error) {
      this.#panels.set(bot.id, { error: messageOf(error) });
    }
  }

  async stop(): Promise<void> {
    const adapters = [...this.#adapters.values()].reverse();
    this.#adapters.clear();
    this.#started = false;

    let failure: unknown;

    for (const adapter of adapters) {
      try {
        await adapter.stop();
      } catch (error) {
        failure ??= error;
      }
    }

    if (failure !== undefined) {
      throw failure;
    }
  }

  /**
   * 运行期连接一个 Bot 的渠道。已连接时直接返回当前状态，
   * 不重复创建适配器。
   */
  async connect(botId: string): Promise<ChannelRuntimeStatus> {
    const bot = this.#requireBot(botId);
    const existing = this.#adapters.get(bot.id);

    if (existing !== undefined) {
      return statusOf(
        bot.id,
        existing,
        this.#panels.get(bot.id),
        this.#noticeSupported(existing.capabilities.channel),
      );
    }

    const factory = this.#requireFactory(bot);
    const credentials = this.#requireCredentials(bot);
    const adapter = factory.create(bot, credentials);

    try {
      await this.#activate(bot, credentials, adapter);
    } catch (error) {
      throw new ChannelError(`Bot ${bot.id} 连接失败：${messageOf(error)}`, { kind: "upstream" });
    }

    return statusOf(
      bot.id,
      adapter,
      this.#panels.get(bot.id),
      this.#noticeSupported(adapter.capabilities.channel),
    );
  }

  /** 断开一个 Bot 的渠道；未连接时幂等返回未连接状态。 */
  async disconnect(botId: string): Promise<ChannelRuntimeStatus> {
    const bot = this.#requireBot(botId);
    const adapter = this.#adapters.get(bot.id);

    if (adapter === undefined) {
      return disconnectedStatus(bot, this.#noticeSupported(bot.channel));
    }

    try {
      await adapter.stop();
    } catch (error) {
      throw new ChannelError(`Bot ${bot.id} 断开失败：${messageOf(error)}`, { kind: "upstream" });
    }

    this.#adapters.delete(bot.id);

    return disconnectedStatus(bot, this.#noticeSupported(bot.channel));
  }

  /** 该 Bot 的渠道是否支持重建连接。 */
  reconnectable(botId: string): boolean {
    return this.#adapters.get(botId)?.reconnect !== undefined;
  }

  /**
   * 重建单个 Bot 的连接；适配器不存在时按首次连接处理。
   * 失败时抛出带原因的错误，由调用方决定是否再次尝试。
   */
  async reconnect(botId: string): Promise<ChannelRuntimeStatus> {
    const bot = this.#requireBot(botId);
    const adapter = this.#adapters.get(bot.id);

    if (adapter === undefined) {
      return this.connect(botId);
    }

    if (adapter.reconnect === undefined) {
      throw new ChannelError(`Bot ${bot.id} 的渠道不支持重建连接`, { kind: "conflict" });
    }

    try {
      await adapter.reconnect();
    } catch (error) {
      throw new ChannelError(`Bot ${bot.id} 重建连接失败：${messageOf(error)}`, {
        kind: "upstream",
      });
    }

    return statusOf(
      bot.id,
      adapter,
      this.#panels.get(bot.id),
      this.#noticeSupported(adapter.capabilities.channel),
    );
  }

  /**
   * 用真实凭据执行一次最小权限的平台调用。不要求适配器已经连接：
   * 已连接时复用现有适配器，否则新建一个不启动的适配器。
   */
  async probe(botId: string): Promise<ChannelProbeResult> {
    const bot = this.#requireBot(botId);
    const factory = this.#requireFactory(bot);
    const credentials = this.#requireCredentials(bot);
    const adapter = this.#adapters.get(bot.id) ?? factory.create(bot, credentials);

    if (adapter.probe === undefined) {
      throw new ChannelError(`Bot ${bot.id} 的渠道不支持自检`, { kind: "conflict" });
    }

    try {
      return await adapter.probe();
    } catch (error) {
      throw new ChannelError(`Bot ${bot.id} 自检失败：${messageOf(error)}`, { kind: "upstream" });
    }
  }

  #requireBot(botId: string): Bot {
    const bot = this.#bots.get(botId);

    if (bot === undefined) {
      throw new ChannelError(`Bot 不存在：${botId}`, { kind: "not_found" });
    }

    if (!bot.enabled) {
      throw new ChannelError(`Bot 已停用：${bot.id}`, { kind: "conflict" });
    }

    return bot;
  }

  #requireFactory(bot: Bot): ChannelAdapterFactory {
    const factory = this.#registry.get(bot.channel);

    if (factory === undefined) {
      throw new ChannelError(`Bot ${bot.id} 的渠道未注册：${bot.channel}`, { kind: "conflict" });
    }

    return factory;
  }

  #requireCredentials(bot: Bot): ChannelCredentials {
    const credentials = this.#credentials[bot.credentialRef];

    if (credentials === undefined) {
      throw new ChannelError(`Bot ${bot.id} 缺少凭据：${bot.credentialRef}`, { kind: "conflict" });
    }

    return credentials;
  }

  hasBot(id: string): boolean {
    return this.#bots.has(id);
  }

  addBot(bot: Bot, credentials: ChannelCredentials): void {
    this.#bots.set(bot.id, bot);
    this.#credentials = { ...this.#credentials, [bot.credentialRef]: credentials };
  }

  /** 用配置文件中的定义与凭据替换已加入的 Bot，不改变连接状态。 */
  updateBot(bot: Bot, credentials: ChannelCredentials): void {
    this.#bots.set(bot.id, bot);
    this.#credentials = { ...this.#credentials, [bot.credentialRef]: credentials };

    // 流式开关无需重建连接，重载配置时就地生效。
    this.#adapters.get(bot.id)?.setStreaming?.(bot.streaming !== false);
  }

  /** 当前 Bot 正在使用的凭据，未加入时返回 undefined。 */
  credentialFor(botId: string): ChannelCredentials | undefined {
    const bot = this.#bots.get(botId);

    return bot === undefined ? undefined : this.#credentials[bot.credentialRef];
  }

  statuses(): ChannelRuntimeStatus[] {
    return [...this.#adapters.entries()].map(([botId, adapter]) =>
      statusOf(
        botId,
        adapter,
        this.#panels.get(botId),
        this.#noticeSupported(adapter.capabilities.channel),
      ),
    );
  }

  #noticeSupported(channel: string): boolean {
    return this.#registry.get(channel)?.createNoticeClient !== undefined;
  }
}

interface PanelState {
  report?: ChannelCommandPanelReport;
  error?: string;
}

function statusOf(
  botId: string,
  adapter: ChannelAdapter,
  panel: PanelState | undefined,
  noticeSupported: boolean,
): ChannelRuntimeStatus {
  const status = adapter.status();

  return {
    botId,
    channel: adapter.capabilities.channel,
    state: status.state,
    noticeSupported,
    ...(status.detail === undefined ? {} : { detail: status.detail }),
    ...(panel?.report === undefined ? {} : { commands: panel.report }),
    ...(panel?.error === undefined ? {} : { commandPanelError: panel.error }),
    updatedAt: status.updatedAt,
  };
}

function disconnectedStatus(bot: Bot, noticeSupported: boolean): ChannelRuntimeStatus {
  return {
    botId: bot.id,
    channel: bot.channel,
    state: "disconnected",
    noticeSupported,
    updatedAt: new Date().toISOString(),
  };
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
