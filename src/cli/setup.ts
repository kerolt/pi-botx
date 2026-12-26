import { existsSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { ChannelManager } from "../core/channel/manager.ts";
import { loadCredentials } from "../core/config/credentials.ts";
import { type PiImPaths, resolvePiImPaths } from "../core/config/paths.ts";
import { loadPiImConfigMigrating } from "../core/config/store.ts";
import { COMMAND_SPECS } from "../core/contracts/commands.ts";
import type { ChannelAdapterFactory, ChannelCredentials } from "../core/contracts/index.ts";
import {
  acquireRunLock,
  ControlServer,
  controlSocketPath,
  type RunLock,
} from "../core/control/index.ts";
import { ControlService } from "../core/control/service.ts";
import type { ReloadedBot, ReloadResult } from "../core/control/types.ts";
import { DeliveryService } from "../core/delivery/service.ts";
import type { Bot } from "../core/domain/bot.ts";
import { Gateway } from "../core/gateway/gateway.ts";
import { clearGracefulStopMarker, LifecycleNoticeService } from "../core/lifecycle/index.ts";
import { ConnectionWatchdog } from "../core/network/index.ts";
import { loadPersonas } from "../core/persona/loader.ts";
import {
  extensionSelectionSummary,
  extensionSelectionWarnings,
} from "../core/runtime/extension-selection.ts";
import { PiRuntime } from "../core/runtime/runtime.ts";
import { StateStore } from "../core/state/store.ts";
import { defaultChannelToolkits } from "./channels.ts";

export type ChannelRegistryFactory = (
  paths: PiImPaths,
) => ReadonlyMap<string, ChannelAdapterFactory>;

export interface AgentRuntimeOptions {
  /** 覆盖 PI_CODING_AGENT_DIR。 */
  agentDir?: string;
  /** 覆盖 PI_IM_DATA_DIR。 */
  dataDir?: string;
  /** 渠道注册表工厂。缺省时不启动任何渠道。 */
  channelRegistry?: ChannelRegistryFactory;
}

export interface AgentRuntime {
  paths: PiImPaths;
  socketPath: string;
  gateway: Gateway;
  state: StateStore;
  control: ControlServer;
  channelManager: ChannelManager;
  delivery: DeliveryService;
  stop(): Promise<void>;
}

/**
 * 加载配置、凭据、人格、状态库与 PiRuntime，创建网关、渠道管理、
 * 投递服务并启动控制 Socket。
 */
export async function startAgentRuntime(options: AgentRuntimeOptions = {}): Promise<AgentRuntime> {
  const paths = resolvePaths(options.agentDir, options.dataDir);
  let state: StateStore | undefined;
  let gateway: Gateway | undefined;
  let channelManager: ChannelManager | undefined;
  let delivery: DeliveryService | undefined;
  let control: ControlServer | undefined;
  let lock: RunLock | undefined;
  let service: ControlService | undefined;
  let watchdog: ConnectionWatchdog | undefined;
  let reloadPromise: Promise<ReloadResult> | undefined;

  try {
    // 进程锁保护陈旧端点清理与绑定，并覆盖整个运行期。
    lock = await acquireRunLock(paths.dataDir);
    // 清理可能残留的优雅停止标记，避免影响后续退出判定。
    await clearGracefulStopMarker(paths.dataDir);

    // 先占住控制端点。第二个 run 必须在恢复队列或连接渠道前失败。
    control = new ControlServer({ socketPath: controlSocketPath(paths.dataDir) });
    await control.start();

    const { config } = await loadPiImConfigMigrating(paths.configPath);
    const credentials = await loadCredentials(paths.credentialsPath);
    const personas = await loadPersonas(paths.personasDir);
    const runtime = await PiRuntime.create({
      agentDir: paths.agentDir,
      sessionDir: join(paths.dataDir, "sessions"),
      builtinSkillPaths: builtinSkillPaths(),
      extensions: config.runtime.extensions ?? [],
    });
    logExtensionSelections(runtime, config.bots);

    state = StateStore.open({ path: join(paths.dataDir, "state.db") });
    const startedAt = new Date().toISOString();

    gateway = new Gateway({
      config,
      state,
      runtime,
      personas,
      credentials,
      paths,
      jobAdapterFor: (botId) => channelManager?.adapterFor(botId),
      adapterFor: (botId) => channelManager?.adapterFor(botId),
      channelToolkits: defaultChannelToolkits(),
    });
    // 先允许持久接收（恢复 running → unknown），暂不调度。
    gateway.start({ schedule: false });

    delivery = new DeliveryService({
      state,
      adapterFor: (botId) => channelManager?.adapterFor(botId),
    });
    // 投递在渠道启动前绑定，确保渠道连接期间的入站不会漏投。
    delivery.attach(gateway);

    const registry = options.channelRegistry?.(paths) ?? new Map();

    channelManager = new ChannelManager({
      bots: config.bots,
      credentials,
      registry,
      commands: COMMAND_SPECS.map((spec) => ({
        name: spec.name.slice(1),
        description: spec.description,
      })),
      onInboundMessage: async (message) => {
        gateway?.accept(message);
      },
      onInteractionAnswer: async (answer) => {
        return requireDefined(gateway, "网关未初始化").answerInteraction(answer);
      },
    });
    await channelManager.start();

    // 连接不可用时不推断原因，直接按状态重建；
    // 切网重建失败、SDK 重试次数用尽与半开连接都由这里接手。
    watchdog = new ConnectionWatchdog({
      target: requireDefined(channelManager, "渠道管理器未初始化"),
      onError: (error) => {
        console.error(`[network] 连接巡检失败：${messageOf(error)}`);
      },
      onRecovered: (botId) => {
        console.error(`[network] ${botId} 已恢复连接`);
      },
    });
    watchdog.start();

    // 渠道与其他服务就绪后再唤醒恢复队列。
    gateway.resumeScheduling();

    service = new ControlService({
      config,
      personas,
      credentials,
      state,
      gateway,
      channelManager,
      startedAt,
      reload: async () => {
        if (reloadPromise !== undefined) return reloadPromise;
        reloadPromise = reloadRuntime(paths, service, gateway, channelManager).finally(() => {
          reloadPromise = undefined;
        });
        return reloadPromise;
      },
    });
    control.attach(service);

    // 渠道连接与调度均已恢复，按尽力而为发送启动提示，不阻塞或中断主进程。
    try {
      const lifecycleService = new LifecycleNoticeService({
        config,
        credentials,
        state,
        registry,
        dataDir: paths.dataDir,
      });
      const invocationId =
        process.env.INVOCATION_ID === undefined || process.env.INVOCATION_ID.trim() === ""
          ? undefined
          : process.env.INVOCATION_ID.trim();
      await lifecycleService.notifyStart(invocationId === undefined ? {} : { invocationId });
    } catch (error) {
      console.error(`[lifecycle] 启动提示发送失败：${messageOf(error)}`);
    }
  } catch (error) {
    await stopResources(watchdog, control, delivery, channelManager, gateway, state, lock);
    throw error;
  }

  const readyState = requireDefined(state, "状态库未初始化");
  const readyGateway = requireDefined(gateway, "网关未初始化");
  const readyManager = requireDefined(channelManager, "渠道管理器未初始化");
  const readyDelivery = requireDefined(delivery, "投递服务未初始化");
  const readyControl = requireDefined(control, "控制服务未初始化");
  const readyWatchdog = requireDefined(watchdog, "连接巡检未初始化");
  const readyLock = requireDefined(lock, "进程锁未获取");

  let stopped = false;

  return {
    paths,
    socketPath: readyControl.socketPath,
    gateway: readyGateway,
    state: readyState,
    control: readyControl,
    channelManager: readyManager,
    delivery: readyDelivery,
    async stop(): Promise<void> {
      if (stopped) {
        return;
      }

      stopped = true;
      await stopResources(
        readyWatchdog,
        readyControl,
        readyDelivery,
        readyManager,
        readyGateway,
        readyState,
        readyLock,
      );
    },
  };
}

/** 启动时输出每个 Bot 的扩展限制与未匹配标识。 */
function logExtensionSelections(runtime: PiRuntime, bots: readonly Bot[]): void {
  for (const bot of bots) {
    const selection = runtime.describeExtensions(bot);

    console.info(`[pimo:extensions] ${bot.id} ${extensionSelectionSummary(selection)}`);

    for (const warning of extensionSelectionWarnings(selection)) {
      console.warn(`[pimo:extensions] ${bot.id} ${warning}`);
    }
  }
}

/** 内建技能目录：发布产物中的 `dist/skills`。源码直接运行时不存在时跳过。 */
function builtinSkillPaths(): string[] {
  const directory = fileURLToPath(new URL("../skills", import.meta.url));

  return existsSync(directory) ? [directory] : [];
}

function resolvePaths(agentDir: string | undefined, dataDir: string | undefined): PiImPaths {
  const env = { ...process.env };
  if (agentDir !== undefined) env.PI_CODING_AGENT_DIR = agentDir;
  if (dataDir !== undefined) env.PI_IM_DATA_DIR = dataDir;
  return resolvePiImPaths(env);
}

/** 运行期重载：加入新 Bot、更新已有 Bot，并重建定义或凭据发生变化的渠道。 */
async function reloadRuntime(
  paths: PiImPaths,
  service: ControlService | undefined,
  gateway: Gateway | undefined,
  channelManager: ChannelManager | undefined,
): Promise<ReloadResult> {
  const activeService = requireDefined(service, "控制服务未初始化");
  const activeGateway = requireDefined(gateway, "网关未初始化");
  const activeManager = requireDefined(channelManager, "渠道管理器未初始化");
  const { config } = await loadPiImConfigMigrating(paths.configPath);
  const credentials = await loadCredentials(paths.credentialsPath);
  const personas = await loadPersonas(paths.personasDir);

  const currentPersonas = new Set(activeService.listPersonas().map((persona) => persona.id));
  const addedPersonas = [...personas.keys()].filter((id) => !currentPersonas.has(id));

  // 新增的人格与已有人格的内容都刷新，之后新建的会话使用最新版本。
  for (const persona of personas.values()) {
    activeGateway.addPersona(persona);
  }

  const bots: ReloadedBot[] = [];

  // 扩展清单需要重启才重新解析，已有 Bot 保留启动时的清单。
  const effectiveBots = config.bots.map((bot) => {
    const previous = activeGateway.getBot(bot.id);

    if (previous === undefined) {
      return bot;
    }

    const next: Bot = { ...bot };
    delete next.extensions;

    return previous.extensions === undefined ? next : { ...next, extensions: previous.extensions };
  });

  for (const bot of effectiveBots) {
    const persona = personas.get(bot.personaId);
    const credential = credentials[bot.credentialRef];

    if (persona === undefined || credential === undefined) {
      bots.push({
        id: bot.id,
        channel: bot.channel,
        state: "failed",
        error: `Bot ${bot.id} 的人格或凭据不存在`,
      });
      continue;
    }

    const previous = activeGateway.getBot(bot.id);

    if (previous === undefined) {
      activeGateway.addBot(bot, persona);
      activeManager.addBot(bot, credential);
      bots.push(await reloadedBot(activeManager, bot, false));
      continue;
    }

    const previousCredential = activeManager.credentialFor(bot.id);
    const reconnect =
      previous.channel !== bot.channel ||
      previous.enabled !== bot.enabled ||
      previous.credentialRef !== bot.credentialRef ||
      !sameCredentials(previousCredential, credential);
    const changed = !sameBot(previous, bot);

    if (reconnect && previous.enabled) {
      try {
        await activeManager.disconnect(bot.id);
      } catch (error) {
        bots.push({
          id: bot.id,
          channel: previous.channel,
          state: "failed",
          updated: true,
          error: messageOf(error),
        });
        continue;
      }
    }

    activeGateway.replaceBot(bot, persona);
    activeManager.updateBot(bot, credential);

    if (reconnect) {
      bots.push(await reloadedBot(activeManager, bot, true));
    } else if (changed) {
      const status = activeManager.statuses().find((entry) => entry.botId === bot.id);

      bots.push({
        id: bot.id,
        channel: bot.channel,
        state: status?.state ?? "disconnected",
        updated: true,
      });
    }
  }

  activeService.replaceSnapshot({ ...config, bots: effectiveBots }, personas, credentials);

  return { bots, personas: addedPersonas };
}

/** 连接一个仍在启用的 Bot，把失败写进重载结果。 */
async function reloadedBot(
  manager: ChannelManager,
  bot: Bot,
  updated: boolean,
): Promise<ReloadedBot> {
  const head = { id: bot.id, channel: bot.channel, ...(updated ? { updated: true as const } : {}) };

  if (!bot.enabled) {
    return { ...head, state: "disconnected" };
  }

  try {
    const status = await manager.connect(bot.id);

    return { ...head, state: status.state };
  } catch (error) {
    return { ...head, state: "failed", error: messageOf(error) };
  }
}

/** 逐字段比较两份凭据，判断重载是否需要重建连接。 */
function sameCredentials(
  previous: ChannelCredentials | undefined,
  next: ChannelCredentials,
): boolean {
  if (previous === undefined) return false;

  const keys = Object.keys(previous);

  if (keys.length !== Object.keys(next).length) return false;

  return keys.every((key) => previous[key] === next[key]);
}

/** 比较两份 Bot 定义，判断重载是否改变了配置。 */
function sameBot(previous: Bot, next: Bot): boolean {
  return (
    previous.name === next.name &&
    previous.channel === next.channel &&
    previous.credentialRef === next.credentialRef &&
    previous.personaId === next.personaId &&
    previous.workspace === next.workspace &&
    previous.cards === next.cards &&
    previous.busyStrategy === next.busyStrategy &&
    previous.enabled === next.enabled &&
    sameModel(previous, next) &&
    JSON.stringify(previous.access) === JSON.stringify(next.access)
  );
}

function sameModel(previous: Bot, next: Bot): boolean {
  if (previous.model === undefined || next.model === undefined) {
    return previous.model === next.model;
  }

  return previous.model.provider === next.model.provider && previous.model.id === next.model.id;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function stopResources(
  watchdog: ConnectionWatchdog | undefined,
  control: ControlServer | undefined,
  delivery: DeliveryService | undefined,
  channelManager: ChannelManager | undefined,
  gateway: Gateway | undefined,
  state: StateStore | undefined,
  lock: RunLock | undefined,
): Promise<void> {
  let failure: unknown;
  const record = (error: unknown): void => {
    failure ??= error;
  };

  // 停止顺序：先停止控制服务响应但保留 Socket 占用，
  // 避免重叠启动在旧进程释放前拿到独占权并改写运行任务。
  try {
    control?.markUnavailable();
  } catch (error) {
    record(error);
  }

  // 先停巡检，避免关闭过程中再次重建连接。
  try {
    await watchdog?.stop();
  } catch (error) {
    record(error);
  }

  // 关闭入站与新任务领取，等待正在执行的任务结束。
  try {
    await gateway?.pause();
  } catch (error) {
    record(error);
  }

  // 任务结束后再等待投递完成，此时渠道仍可用。
  try {
    await delivery?.drain();
  } catch (error) {
    record(error);
  }

  try {
    await channelManager?.stop();
  } catch (error) {
    record(error);
  }

  try {
    await gateway?.stop();
  } catch (error) {
    record(error);
  }

  state?.close();

  // 状态库关闭后才释放 Socket，重叠启动在整个停止过程中都会失败。
  try {
    await control?.stop();
  } catch (error) {
    record(error);
  }

  // 锁最后释放，覆盖整个停止过程。
  try {
    await lock?.release();
  } catch (error) {
    record(error);
  }

  if (failure !== undefined) {
    throw failure;
  }
}

function requireDefined<T>(value: T | undefined, message: string): T {
  if (value === undefined) {
    throw new Error(message);
  }

  return value;
}
