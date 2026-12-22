import { join, resolve } from "node:path";
import {
  type CreateAgentSessionOptions,
  createAgentSession,
  createCodemodeExtension,
  createMcpExtension,
  createToolSearchExtension,
  DefaultResourceLoader,
  ModelRuntime,
  type ResourceDiagnostic,
  SessionManager,
  SettingsManager,
  type Skill,
  type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import type { Bot, ModelRef } from "../domain/bot.ts";
import type { PersonaPreset } from "../domain/persona.ts";
import { createAskUserExtension } from "./ask-user-extension.ts";
import { RuntimeError } from "./errors.ts";
import {
  buildExtensionCatalog,
  type ExtensionCatalog,
  type ExtensionSelection,
  selectExtensions,
} from "./extension-selection.ts";
import { SessionHandle, type ThinkingLevel } from "./session-handle.ts";

type ResolvedModel = NonNullable<ReturnType<ModelRuntime["getModel"]>>;

export interface PiRuntimeOptions {
  /** Pi agent directory，普通 `pi` 与 `pimo` 共享。 */
  agentDir: string;
  /** 会话目录，由启动层传入 pimo 的数据目录。 */
  sessionDir: string;
  /** 内建技能目录，发布产物中的 `dist/skills`。不存在时跳过。 */
  builtinSkillPaths?: string[];
  /** 全局扩展清单，省略或为空表示沿用 Pi 全局资源。 */
  extensions?: readonly string[];
}

export interface OpenSessionOptions {
  bot: Bot;
  /** 会话路由键，用于 IM 上下文与错误信息。 */
  targetKey: string;
  persona: PersonaPreset;
  /** 已有会话文件，提供时恢复该会话。 */
  sessionFile?: string;
  /** 工作区目录，默认使用 Bot 配置中的工作区。 */
  cwd?: string;
  /** 会话文件目录的覆盖值，任务会话按任务分目录。 */
  sessionDir?: string;
  /** 明确指定的模型，优先于 Bot 默认模型；不可用时抛出。 */
  model?: ModelRef;
  /** 任务会话把 `ctx.ui` 交互一律按取消结算。 */
  cancelUi?: boolean;
  /** 本次会话额外注册的工具，任务会话传空数组。 */
  customTools?: ToolDefinition[];
  thinkingLevel?: ThinkingLevel;
  /** 交互请求的默认有效期，未提供时句柄使用十分钟。 */
  interactionTimeoutMs?: number;
}

/**
 * Pi SDK 会话运行时。整个进程共享一个 `ModelRuntime`，
 * 每个聊天创建独立的 `AgentSession`。
 */
export class PiRuntime {
  readonly agentDir: string;
  readonly sessionDir: string;
  readonly modelRuntime: ModelRuntime;
  readonly builtinSkillPaths: readonly string[];
  readonly extensions: readonly string[];
  readonly extensionCatalog: ExtensionCatalog;

  private constructor(
    agentDir: string,
    sessionDir: string,
    modelRuntime: ModelRuntime,
    builtinSkillPaths: readonly string[],
    extensions: readonly string[],
    extensionCatalog: ExtensionCatalog,
  ) {
    this.agentDir = agentDir;
    this.sessionDir = sessionDir;
    this.modelRuntime = modelRuntime;
    this.builtinSkillPaths = builtinSkillPaths;
    this.extensions = extensions;
    this.extensionCatalog = extensionCatalog;
  }

  static async create(options: PiRuntimeOptions): Promise<PiRuntime> {
    const agentDir = resolve(options.agentDir);
    const sessionDir = resolve(options.sessionDir);
    const modelRuntime = await ModelRuntime.create({
      authPath: join(agentDir, "auth.json"),
      modelsPath: join(agentDir, "models.json"),
    });

    const settingsManager = SettingsManager.create(agentDir, agentDir, {
      projectTrusted: false,
    });
    await settingsManager.reload();
    const extensionCatalog = await buildExtensionCatalog({
      agentDir,
      cwd: agentDir,
      settingsManager,
    });

    return new PiRuntime(
      agentDir,
      sessionDir,
      modelRuntime,
      options.builtinSkillPaths ?? [],
      options.extensions ?? [],
      extensionCatalog,
    );
  }

  /** 计算该 Bot 生效的扩展清单，供启动日志与诊断使用。 */
  describeExtensions(bot: Bot): ExtensionSelection {
    return selectExtensions(this.extensionCatalog, this.extensions, bot.extensions);
  }

  hasModel(provider: string, id: string): boolean {
    return this.modelRuntime.getModel(provider, id) !== undefined;
  }

  /**
   * 新建或恢复一个会话。新建时 SessionManager 会在会话目录下创建文件，
   * 恢复时按 `sessionFile` 打开既有记录。
   */
  async openSession(options: OpenSessionOptions): Promise<SessionHandle> {
    const { bot, persona, targetKey } = options;
    const workspace = resolve(options.cwd ?? bot.workspace);
    const settingsManager = SettingsManager.create(workspace, this.agentDir, {
      projectTrusted: false,
    });
    const selection = this.describeExtensions(bot);
    const resourceLoader = await createResourceLoader({
      agentDir: this.agentDir,
      workspace,
      bot,
      targetKey,
      persona,
      settingsManager,
      builtinSkillPaths: this.builtinSkillPaths,
      ...(selection.unrestricted
        ? {}
        : { selectedExtensionPaths: selection.selected.map((item) => item.entry.path) }),
    });
    const activeSessionDir = resolve(options.sessionDir ?? this.sessionDir);
    const sessionManager =
      options.sessionFile === undefined
        ? SessionManager.create(workspace, activeSessionDir)
        : SessionManager.open(resolve(options.sessionFile), activeSessionDir, workspace);
    // 明确指定的模型优先；未指定时把 Bot.model 作为新会话的默认值。
    // 恢复已有会话时把模型留给 Pi 从会话记录中恢复。
    const requestedModel =
      options.model ?? (options.sessionFile === undefined ? bot.model : undefined);
    const model = requestedModel === undefined ? undefined : this.requireModel(requestedModel);

    const sessionOptions: CreateAgentSessionOptions = {
      cwd: workspace,
      agentDir: this.agentDir,
      modelRuntime: this.modelRuntime,
      settingsManager,
      resourceLoader,
      sessionManager,
      ...(model === undefined ? {} : { model }),
      ...(options.customTools === undefined ? {} : { customTools: options.customTools }),
      ...(options.thinkingLevel === undefined ? {} : { thinkingLevel: options.thinkingLevel }),
      ...(persona.tools === undefined ? {} : { tools: persona.tools }),
    };

    const { session, modelFallbackMessage } = await createAgentSession(sessionOptions);

    const handle = new SessionHandle({
      session,
      botId: bot.id,
      targetKey,
      personaId: persona.id,
      ...(options.cancelUi === undefined ? {} : { cancelUi: options.cancelUi }),
      ...(modelFallbackMessage === undefined ? {} : { modelFallbackMessage }),
      ...(options.interactionTimeoutMs === undefined
        ? {}
        : { interactionTimeoutMs: options.interactionTimeoutMs }),
    });

    // 扩展的交互请求通过句柄转成聊天里的提问；
    // 同时触发 session_start，MCP 扩展在这一步连接服务。
    await session.bindExtensions({ uiContext: handle.uiContext, mode: "rpc" });

    return handle;
  }

  private requireModel(ref: ModelRef): ResolvedModel {
    const model = this.modelRuntime.getModel(ref.provider, ref.id);

    if (model === undefined) {
      throw new RuntimeError(`模型不可用：${ref.provider}/${ref.id}`);
    }

    return model;
  }
}

interface ResourceLoaderInput {
  agentDir: string;
  workspace: string;
  bot: Bot;
  targetKey: string;
  persona: PersonaPreset;
  settingsManager: SettingsManager;
  builtinSkillPaths: readonly string[];
  /** 允许加载的扩展入口；`undefined` 表示不限制。 */
  selectedExtensionPaths?: readonly string[];
}

/**
 * 加载全局扩展、技能、提示模板与 MCP 配置，并显式加入
 * codemode、tool_search、MCP 与 ask-user 四个内置扩展。
 * 人格声明的技能会过滤全局技能列表，工作区项目信任保持关闭。
 * 提供扩展入口时只加载这些入口，跳过全局扩展发现。
 */
async function createResourceLoader(input: ResourceLoaderInput): Promise<DefaultResourceLoader> {
  const loader = new DefaultResourceLoader({
    cwd: input.workspace,
    agentDir: input.agentDir,
    settingsManager: input.settingsManager,
    ...(input.selectedExtensionPaths === undefined
      ? {}
      : {
          noExtensions: true,
          additionalExtensionPaths: [...input.selectedExtensionPaths],
        }),
    extensionFactories: [
      { name: "codemode", factory: createCodemodeExtension(), replaceable: true },
      { name: "tool_search", factory: createToolSearchExtension(), replaceable: true },
      { name: "mcp", factory: createMcpExtension(), replaceable: true },
      { name: "ask-user", factory: createAskUserExtension(), replaceable: true },
    ],
    ...(input.builtinSkillPaths.length === 0
      ? {}
      : { additionalSkillPaths: [...input.builtinSkillPaths] }),
    skillsOverride: (base) => filterPersonaSkills(input.persona.skills, base),
    appendSystemPromptOverride: (base) => [
      ...base,
      buildImContext(input.bot, input.targetKey, input.workspace),
      buildPersonaContext(input.persona),
    ],
  });

  await loader.reload({ resolveProjectTrust: async () => false });

  return loader;
}

interface SkillsResult {
  skills: Skill[];
  diagnostics: ResourceDiagnostic[];
}

/** 人格未声明技能时保留全部技能，声明后按名称过滤。 */
function filterPersonaSkills(
  skills: readonly string[] | undefined,
  base: SkillsResult,
): SkillsResult {
  if (skills === undefined) {
    return base;
  }

  const allowed = new Set(skills);

  return {
    skills: base.skills.filter((skill) => allowed.has(skill.name)),
    diagnostics: base.diagnostics,
  };
}

function buildImContext(bot: Bot, targetKey: string, workspace: string): string {
  return [
    "## IM 运行环境",
    `- Bot：${bot.id}（${bot.name}）`,
    `- 渠道：${bot.channel}`,
    `- 会话路由键：${targetKey}`,
    `- 工作区：${workspace}`,
    "用户消息来自聊天平台，回复内容会直接投递到对应会话。",
  ].join("\n");
}

function buildPersonaContext(persona: PersonaPreset): string {
  return ["## PersonaPreset", persona.name, persona.systemPrompt].join("\n\n");
}
