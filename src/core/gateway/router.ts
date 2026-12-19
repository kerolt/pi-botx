import { stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { isMissingPath } from "../config/store.ts";
import type { InboundMessage } from "../contracts/message.ts";
import { type DeliveryTarget, deliveryChatKey, deliveryTargetKey } from "../contracts/target.ts";
import type { Bot } from "../domain/bot.ts";
import { type PersonaPreset, parsePersonaPreset } from "../domain/persona.ts";
import type { PiRuntime } from "../runtime/runtime.ts";
import type { SessionHandle } from "../runtime/session-handle.ts";
import type { StateStore } from "../state/store.ts";
import type { SessionBinding } from "../state/types.ts";
import { GatewayError } from "./errors.ts";

export interface SessionRouterOptions {
  runtime: PiRuntime;
  state: StateStore;
  /** 解析回调：每次新建会话都读取最新的人格集合。 */
  personas: () => ReadonlyMap<string, PersonaPreset>;
  /** 聊天会话的额外工具，按 Bot 与目标键创建。任务会话不注册这些工具。 */
  customTools?: (bot: Bot, targetKey: string) => ToolDefinition[];
}

interface AgentsFileState {
  exists: boolean;
  mtimeMs: number;
  size: number;
}

interface OpenConditions {
  cwd: string;
  agents: AgentsFileState;
}

/**
 * 会话路由：按投递目标键查找绑定，创建或恢复 SessionHandle。
 * 新会话把完整 PersonaPreset 定义作为快照写入绑定。
 */
export class SessionRouter {
  readonly #runtime: PiRuntime;
  readonly #state: StateStore;
  readonly #personas: () => ReadonlyMap<string, PersonaPreset>;
  readonly #customTools: ((bot: Bot, targetKey: string) => ToolDefinition[]) | undefined;
  readonly #pending = new Map<string, Promise<SessionHandle>>();
  readonly #handles = new Map<string, SessionHandle>();
  readonly #conditions = new Map<string, OpenConditions>();

  constructor(options: SessionRouterOptions) {
    this.#runtime = options.runtime;
    this.#state = options.state;
    this.#personas = options.personas;
    this.#customTools = options.customTools;
  }

  /** 已打开的会话，供状态查询与测试使用。 */
  getHandle(targetKey: string): SessionHandle | undefined {
    return this.#handles.get(targetKey);
  }

  async resolve(bot: Bot, message: InboundMessage): Promise<SessionHandle> {
    const targetKey = deliveryTargetKey(message.target);
    const handle = this.#handles.get(targetKey);

    if (handle !== undefined) {
      const conditions = await this.#conditionsFor(bot, message.target);
      const recorded = this.#conditions.get(targetKey);

      if (recorded !== undefined && sameConditions(recorded, conditions)) {
        return handle;
      }

      // 工作区或 AGENTS.md 已变化，释放旧句柄并按同一会话文件重新打开。
      handle.dispose();
      this.#handles.delete(targetKey);
      this.#conditions.delete(targetKey);
    }

    const pending = this.#pending.get(targetKey);
    if (pending !== undefined) {
      return pending;
    }

    const promise = this.#open(bot, message, targetKey);
    this.#pending.set(targetKey, promise);

    try {
      const opened = await promise;
      this.#handles.set(targetKey, opened);
      return opened;
    } finally {
      this.#pending.delete(targetKey);
    }
  }

  dispose(): void {
    for (const handle of this.#handles.values()) {
      handle.dispose();
    }

    this.#handles.clear();
    this.#pending.clear();
    this.#conditions.clear();
  }

  /**
   * 解除一个目标键的绑定：释放会话缓存并删除绑定记录，
   * 旧会话文件保留。返回是否存在可释放的会话。
   */
  drop(targetKey: string): boolean {
    const handle = this.#handles.get(targetKey);
    const binding = this.#state.bindings.findByTargetKey(targetKey);

    if (handle !== undefined) {
      handle.dispose();
      this.#handles.delete(targetKey);
      this.#conditions.delete(targetKey);
    }

    this.#state.bindings.delete(targetKey);

    return handle !== undefined || binding !== undefined;
  }

  /**
   * 只释放一个目标键的会话缓存，保留绑定记录。
   * 供绑定变更后让下一条消息重新按新绑定打开会话。
   */
  evict(targetKey: string): boolean {
    const handle = this.#handles.get(targetKey);

    if (handle === undefined) {
      return false;
    }

    handle.dispose();
    this.#handles.delete(targetKey);
    this.#conditions.delete(targetKey);

    return true;
  }

  async #open(bot: Bot, message: InboundMessage, targetKey: string): Promise<SessionHandle> {
    const binding = this.#state.bindings.findByTargetKey(targetKey);
    const persona =
      binding === undefined ? this.#requirePersona(bot.personaId) : personaFromBinding(binding);
    const conditions = await this.#conditionsFor(bot, message.target);

    const handle = await this.#runtime.openSession({
      bot,
      targetKey,
      persona,
      ...(binding === undefined ? {} : { sessionFile: binding.sessionFile }),
      cwd: conditions.cwd,
      ...(this.#customTools === undefined
        ? {}
        : { customTools: this.#customTools(bot, targetKey) }),
    });

    if (binding === undefined) {
      this.#saveBinding(bot, message, targetKey, persona, handle);
    }

    this.#conditions.set(targetKey, conditions);

    return handle;
  }

  async #conditionsFor(bot: Bot, target: DeliveryTarget): Promise<OpenConditions> {
    const chatKey = deliveryChatKey(target);
    const workspace = this.#state.workspaces.findByChatKey(chatKey)?.workspace ?? bot.workspace;
    const cwd = resolve(workspace);

    return { cwd, agents: await readAgentsFileState(cwd) };
  }

  #saveBinding(
    bot: Bot,
    message: InboundMessage,
    targetKey: string,
    persona: PersonaPreset,
    handle: SessionHandle,
  ): void {
    const sessionFile = handle.sessionFile;

    if (sessionFile === undefined) {
      handle.dispose();
      throw new GatewayError(`新建会话未生成会话文件：${targetKey}`);
    }

    this.#state.bindings.upsert({
      targetKey,
      botId: bot.id,
      channel: message.target.channel,
      tenantOrDomain: message.target.tenantOrDomain,
      chatId: message.target.chatId,
      ...(message.target.threadId === undefined ? {} : { threadId: message.target.threadId }),
      sessionFile,
      personaId: persona.id,
      personaSnapshot: persona.systemPrompt,
      personaDefinition: JSON.stringify(persona),
    });
  }

  #requirePersona(personaId: string): PersonaPreset {
    const persona = this.#personas().get(personaId);

    if (persona === undefined) {
      throw new GatewayError(`PersonaPreset 不存在：${personaId}`);
    }

    return persona;
  }
}

function sameConditions(first: OpenConditions, second: OpenConditions): boolean {
  return (
    first.cwd === second.cwd &&
    first.agents.exists === second.agents.exists &&
    first.agents.mtimeMs === second.agents.mtimeMs &&
    first.agents.size === second.agents.size
  );
}

async function readAgentsFileState(cwd: string): Promise<AgentsFileState> {
  try {
    const stats = await stat(join(cwd, "AGENTS.md"));

    return { exists: true, mtimeMs: stats.mtimeMs, size: stats.size };
  } catch (error) {
    if (isMissingPath(error)) {
      return { exists: false, mtimeMs: 0, size: 0 };
    }

    throw error;
  }
}

/**
 * 旧绑定没有 persona_definition 时，用 persona_id 与 persona_snapshot
 * 构造兼容的人格定义。
 */
function personaFromBinding(binding: SessionBinding): PersonaPreset {
  if (binding.personaDefinition !== undefined) {
    return parsePersonaPreset(JSON.parse(binding.personaDefinition));
  }

  return {
    id: binding.personaId,
    name: binding.personaId,
    systemPrompt: binding.personaSnapshot,
  };
}
