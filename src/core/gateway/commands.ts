import { open, stat } from "node:fs/promises";
import { join } from "node:path";
import { resolveWorkspacePath } from "../config/paths.ts";
import type { PiImConfig } from "../config/schema.ts";
import { isMissingPath } from "../config/store.ts";
import {
  COMMAND_NAMES,
  COMMAND_SPECS,
  type CommandName,
  type CommandSpec,
} from "../contracts/commands.ts";
import type { InboundMessage } from "../contracts/message.ts";
import type { StructuredReply } from "../contracts/reply.ts";
import { deliveryChatKey, deliveryTargetKey } from "../contracts/target.ts";
import type { Bot, ModelRef } from "../domain/bot.ts";
import type { PersonaPreset } from "../domain/persona.ts";
import { JobError } from "../jobs/schedule.ts";
import type { ScheduleService } from "../jobs/service.ts";
import { targetKeyOf } from "../jobs/service.ts";
import type { StateStore } from "../state/store.ts";
import { formatDisplayTimeShort, formatOptionalDisplayTimestamp } from "../time.ts";
import { formatContextUsage } from "./context-window.ts";
import { GatewayError } from "./errors.ts";
import { commandReply, errorReply, successReply, warningReply } from "./replies.ts";
import type { SessionRouter } from "./router.ts";

/** 命令别名与规范名的对应关系。 */
export const COMMAND_ALIASES = { "/persona": "/preset" } as const;

export type CommandAlias = keyof typeof COMMAND_ALIASES;

/** 必须立即执行、不能排在运行中回合之后的命令。 */
const IMMEDIATE_COMMANDS: readonly CommandName[] = ["/stop", "/steer", "/workspace", "/init"];

export interface CommandServices {
  state: StateStore;
  router: SessionRouter;
  schedule: ScheduleService;
  config: PiImConfig;
  startedAt: string;
  beginAbortRequest: (turnId: string) => void;
  finishAbortRequest: (turnId: string) => void;
  /** 当前可用人格，解析回调保证切人格后读到最新值。 */
  personas: () => ReadonlyMap<string, PersonaPreset>;
  /**
   * 切换 Bot 的默认人格：先写配置文件，成功后更新内存中的 Bot。
   * 返回更新后的 Bot。
   */
  switchPersona: (botId: string, personaId: string) => Promise<Bot>;
  /** 模型目录：可用模型、已注册模型与已注册 provider。 */
  modelCatalog: () => Promise<ModelCatalog>;
  /**
   * 切换或清除 Bot 的默认模型：先写配置文件，成功后更新内存中的 Bot。
   * `model` 为 undefined 时清除默认模型。
   */
  switchModel: (botId: string, model: ModelRef | undefined) => Promise<Bot>;
  /**
   * 切换 Bot 的流式回复：写配置文件并就地调整渠道能力，下一个回合生效。
   * 已投入的回合沿用原有发送方式。
   */
  switchStreaming: (botId: string, streaming: boolean) => Promise<Bot>;
  /** 删除聊天级工作区记录，表示该聊天的工作区使用 Bot 默认值。 */
  deleteWorkspace: (chatKey: string) => void;
  setWorkspace: (chatKey: string, workspace: string) => Promise<void>;
}
/** 模型目录快照，全部为 `provider/id` 形式的真实模型定义。 */
export interface ModelCatalog {
  /** 本机可用的模型；没有配置凭据时列出已注册模型。 */
  available: readonly ModelRef[];
  /** `available` 是否来自凭据已配置的可用性快照。 */
  credentialsConfigured: boolean;
  /** 已注册的全部模型，包含未配置凭据的 provider。 */
  registered: readonly ModelRef[];
  /** 已注册的 provider ID。 */
  providers: readonly string[];
}

/** 把别名折算成规范名，未知命令原样返回。 */
export function normalizeCommandName(name: string): string {
  const aliases: Readonly<Record<string, string>> = COMMAND_ALIASES;

  return aliases[name] ?? name;
}

export function isKnownCommand(name: string): name is CommandName {
  return (COMMAND_NAMES as readonly string[]).includes(normalizeCommandName(name));
}

export function isImmediateCommand(name: string): boolean {
  return (IMMEDIATE_COMMANDS as readonly string[]).includes(normalizeCommandName(name));
}

/** 命令权限：管理员或命令白名单（含通配符）。别名与规范名均可写入白名单。 */
export function commandAllowed(bot: Bot, senderId: string, name: string): boolean {
  if (bot.access.admins.includes(senderId)) {
    return true;
  }

  const allow = bot.access.commands.allow;
  const canonical = normalizeCommandName(name);

  return allow.includes("*") || allow.includes(name) || allow.includes(canonical);
}

/** 取命令名之后的文本参数。 */
export function commandArgs(message: InboundMessage): string {
  const text = textOf(message).trim();
  const firstSpace = text.search(/\s/);

  return firstSpace < 0 ? "" : text.slice(firstSpace).trim();
}

function textOf(message: InboundMessage): string {
  return message.blocks
    .filter((block) => block.kind === "text")
    .map((block) => (block.kind === "text" ? block.text : ""))
    .join("\n");
}

/**
 * 执行一条控制命令，返回结构化回复。回复由调用方通过渠道投递，
 * 命令本身不进入 Pi 模型。
 */
export async function executeCommand(
  services: CommandServices,
  bot: Bot,
  message: InboundMessage,
  rawName: string,
): Promise<StructuredReply> {
  const targetKey = deliveryTargetKey(message.target);
  const name = normalizeCommandName(rawName);

  switch (name) {
    case "/help":
      return helpReply();
    case "/status":
      return statusReply(services, bot, message);
    case "/new":
      return newSessionReply(services, targetKey);
    case "/stop":
      return stopReply(services, targetKey);
    case "/steer":
      return steerReply(services, targetKey, commandArgs(message));
    case "/compact":
      return compactReply(services, bot, message, targetKey);
    case "/preset":
      return presetReply(services, bot, message);
    case "/model":
      return modelReply(services, bot, message, targetKey);
    case "/streaming":
      return streamingReply(services, bot, message);
    case "/workspace":
      return workspaceReply(services, bot, message, targetKey);
    case "/init":
      return initReply(services, bot, message, targetKey);
    case "/history":
      return historyReply(services, bot, message, targetKey);
    case "/job":
      return jobReply(services, bot, message, targetKey);
    default:
      throw new GatewayError(`未知命令：${rawName}`);
  }
}

function helpReply(specs: readonly CommandSpec[] = COMMAND_SPECS): StructuredReply {
  const rows = specs.map((spec) => ({
    label: spec.usage === undefined ? spec.name : `${spec.name} ${spec.usage}`,
    value: `${spec.description}${spec.adminOnly === true ? "（仅管理员）" : ""}`,
  }));

  return commandReply({
    title: "可用命令",
    entries: { rows },
    footer: "别名 /persona 等同 /preset",
  });
}

function statusReply(
  services: CommandServices,
  bot: Bot,
  message: InboundMessage,
): StructuredReply {
  const targetKey = deliveryTargetKey(message.target);
  const handle = services.router.getHandle(targetKey);
  const binding = services.state.bindings.findByTargetKey(targetKey);
  const workspace = services.state.workspaces.findByChatKey(deliveryChatKey(message.target));

  return commandReply({
    title: "运行状态",
    fields: [
      { label: "Bot", value: `${bot.id}（${bot.channel}）` },
      { label: "人格", value: binding?.personaId ?? bot.personaId },
      {
        label: "会话",
        value: binding === undefined ? "未建立" : handle === undefined ? "已绑定未加载" : "已加载",
      },
      { label: "状态", value: handle?.isBusy === true ? "正在执行" : "空闲" },
      {
        label: "模型",
        value: handle?.model === undefined ? "Pi 默认" : formatModel(handle.model),
      },
      { label: "上下文窗口", value: formatContextUsage(handle?.contextUsage) },
      { label: "工作区", value: workspace?.workspace ?? bot.workspace },
    ],
    footer: "发送 /help 查看全部命令",
  });
}

function newSessionReply(services: CommandServices, targetKey: string): StructuredReply {
  const handle = services.router.getHandle(targetKey);

  if (handle?.isBusy === true) {
    return warningReply({
      title: "新建会话",
      sections: [{ markdown: "会话正在执行，暂时无法新建会话。可以先用 /stop 停止当前回答。" }],
    });
  }

  const queued = services.state.turns
    .listByTarget(targetKey)
    .filter((turn) => turn.state === "queued").length;

  if (queued > 0) {
    return warningReply({
      title: "新建会话",
      sections: [{ markdown: `队列中还有 ${queued} 条待处理消息，暂不新建会话。` }],
    });
  }

  const dropped = services.router.drop(targetKey);

  return dropped
    ? successReply({
        title: "新建会话",
        sections: [
          {
            markdown:
              "已解除当前会话绑定并释放缓存，旧会话文件保留。下一条消息将使用默认人格新建会话，工作区保持不变。",
          },
        ],
      })
    : commandReply({
        title: "新建会话",
        sections: [
          { markdown: "当前没有已绑定的会话，下一条消息会直接新建会话，工作区保持不变。" },
        ],
      });
}

async function stopReply(services: CommandServices, targetKey: string): Promise<StructuredReply> {
  const turnId = runningTurnId(services, targetKey);
  if (turnId === undefined) {
    return commandReply({
      title: "停止回答",
      sections: [{ markdown: "当前没有正在执行的任务。" }],
    });
  }

  const handle = await waitForHandle(services, targetKey, turnId);
  if (services.state.turns.find(turnId)?.state !== "running") {
    return commandReply({
      title: "停止回答",
      sections: [{ markdown: "要停止的任务已结束。" }],
    });
  }

  if (handle === undefined) {
    return warningReply({
      title: "停止回答",
      sections: [{ markdown: "会话正在准备，请稍后重试 /stop。" }],
    });
  }

  services.beginAbortRequest(turnId);
  try {
    await handle.abort();
  } finally {
    services.finishAbortRequest(turnId);
  }

  return successReply({
    title: "停止回答",
    sections: [{ markdown: "已停止当前回答。排队中的消息保持不变。" }],
  });
}

async function steerReply(
  services: CommandServices,
  targetKey: string,
  text: string,
): Promise<StructuredReply> {
  if (text === "") {
    return commandReply({
      title: "补充说明",
      sections: [{ markdown: "用法：/steer <需要补充的文字>" }],
    });
  }

  const turnId = runningTurnId(services, targetKey);
  if (turnId === undefined) {
    return commandReply({
      title: "补充说明",
      sections: [{ markdown: "当前没有正在执行的任务，请直接发送这条消息。" }],
    });
  }

  const handle = await waitForHandle(services, targetKey, turnId);
  if (services.state.turns.find(turnId)?.state !== "running") {
    return commandReply({
      title: "补充说明",
      sections: [{ markdown: "要补充的任务已结束，请直接发送这条消息。" }],
    });
  }

  if (handle === undefined) {
    return warningReply({
      title: "补充说明",
      sections: [{ markdown: "会话正在准备，请稍后重试 /steer。" }],
    });
  }

  await handle.steer(text);

  return successReply({
    title: "补充说明",
    sections: [{ markdown: "已把补充说明交给正在执行的回答。" }],
  });
}

/**
 * 等待正在创建的会话就绪。/stop 与 /steer 可能在会话建立过程中到达，
 * 短暂等待比直接报错更符合预期。
 */
async function waitForHandle(
  services: CommandServices,
  targetKey: string,
  turnId: string,
  timeoutMs = 2000,
): Promise<Awaited<ReturnType<CommandServices["router"]["resolve"]>> | undefined> {
  const deadline = Date.now() + timeoutMs;

  while (true) {
    const handle = services.router.getHandle(targetKey);

    if (handle !== undefined) {
      return handle;
    }

    if (services.state.turns.find(turnId)?.state !== "running" || Date.now() > deadline) {
      return undefined;
    }

    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

function runningTurnId(services: CommandServices, targetKey: string): string | undefined {
  return services.state.turns.listByTarget(targetKey).find((turn) => turn.state === "running")?.id;
}

async function compactReply(
  services: CommandServices,
  bot: Bot,
  message: InboundMessage,
  targetKey: string,
): Promise<StructuredReply> {
  if (services.state.bindings.findByTargetKey(targetKey) === undefined) {
    return commandReply({
      title: "压缩上下文",
      sections: [{ markdown: "当前没有已建立的会话，无法压缩。" }],
    });
  }

  const handle = await services.router.resolve(bot, message);
  if (handle.isBusy) {
    return warningReply({
      title: "压缩上下文",
      sections: [{ markdown: "会话正在执行，暂时无法压缩。可以先用 /stop 停止当前回答。" }],
    });
  }

  await handle.compact();

  return successReply({
    title: "压缩上下文",
    sections: [{ markdown: "已压缩当前会话上下文。" }],
  });
}

/** 查看或切换 Bot 的默认人格。 */
async function presetReply(
  services: CommandServices,
  bot: Bot,
  message: InboundMessage,
): Promise<StructuredReply> {
  const personas = services.personas();
  const requested = commandArgs(message)
    .split(/\s+/)
    .filter((part) => part !== "")[0];

  if (requested === undefined) {
    return presetListReply(bot, personas);
  }

  if (!bot.access.admins.includes(message.sender.id)) {
    return warningReply({
      title: "默认人格",
      sections: [{ markdown: "只有管理员可以切换人格。" }],
    });
  }

  const target = personas.get(requested);

  if (target === undefined) {
    return warningReply({
      title: "默认人格",
      sections: [
        {
          markdown: `人格不存在：${requested}\n可用 ID：${[...personas.keys()].join("，")}`,
        },
      ],
    });
  }

  if (requested === bot.personaId) {
    return commandReply({
      title: "默认人格",
      sections: [{ markdown: `当前默认人格已经是 ${requested}，无需切换。` }],
    });
  }

  const updated = await services.switchPersona(bot.id, requested);

  return successReply({
    title: "默认人格",
    sections: [
      { markdown: `已把默认人格切换为 ${updated.personaId}（${target.name}）。` },
      { markdown: "新会话将使用该人格；当前会话沿用原有快照，发送 /new 后可立即切换。" },
    ],
  });
}

function presetListReply(bot: Bot, personas: ReadonlyMap<string, PersonaPreset>): StructuredReply {
  const current = personas.get(bot.personaId);
  const lines = [...personas.values()].map((persona) => {
    const description = persona.description === undefined ? "" : ` — ${persona.description}`;
    const marker = persona.id === bot.personaId ? "（当前）" : "";

    return `**${persona.id}**（${persona.name}）${description}${marker}`;
  });

  return commandReply({
    title: "默认人格",
    fields: [
      {
        label: "当前默认人格",
        value: `${bot.personaId}${current === undefined ? "（人格文件缺失）" : `（${current.name}）`}`,
      },
    ],
    sections: [{ title: "可用人格", markdown: lines.join("\n") }],
    footer: "用法：/preset <id> 切换默认人格（仅管理员）",
  });
}

/** 模型参数格式：单个 provider/id。 */
const PROVIDER_PATTERN = /^[a-z][a-z0-9-]*$/;
const MODEL_ID_PATTERN = /^[^/\s]+$/;
const MODEL_USAGE = "用法：/model <provider>/<id> 切换默认模型；/model default 回到 Pi 默认模型。";

/** 查看当前模型与可用模型，或切换 Bot 的默认模型。 */
async function modelReply(
  services: CommandServices,
  bot: Bot,
  message: InboundMessage,
  targetKey: string,
): Promise<StructuredReply> {
  const argument = commandArgs(message)
    .split(/\s+/)
    .filter((part) => part !== "")[0];

  if (argument === undefined) {
    return modelListReply(services, bot, targetKey);
  }

  if (!bot.access.admins.includes(message.sender.id)) {
    return warningReply({
      title: "默认模型",
      sections: [{ markdown: "只有管理员可以切换模型。" }],
    });
  }

  if (argument === "default") {
    return clearModelReply(services, bot);
  }

  const requested = parseModelRef(argument);
  if (requested === undefined) {
    return commandReply({ title: "默认模型", sections: [{ markdown: MODEL_USAGE }] });
  }

  const catalog = await services.modelCatalog();
  const known = catalog.registered.some(
    (model) => model.provider === requested.provider && model.id === requested.id,
  );

  if (!known) {
    return unavailableModelReply(requested, catalog);
  }

  if (bot.model?.provider === requested.provider && bot.model.id === requested.id) {
    return commandReply({
      title: "默认模型",
      sections: [{ markdown: `当前默认模型已经是 ${formatModel(requested)}，无需切换。` }],
    });
  }

  await services.switchModel(bot.id, requested);

  return successReply({
    title: "默认模型",
    sections: [
      { markdown: `已把默认模型切换为 ${formatModel(requested)}。` },
      { markdown: "新会话将使用该模型；当前会话沿用原模型，发送 /new 后可使用新模型。" },
    ],
  });
}

async function clearModelReply(services: CommandServices, bot: Bot): Promise<StructuredReply> {
  if (bot.model === undefined) {
    return commandReply({
      title: "默认模型",
      sections: [{ markdown: "当前已经是 Pi 默认模型，无需切换。" }],
    });
  }

  await services.switchModel(bot.id, undefined);

  return successReply({
    title: "默认模型",
    sections: [
      { markdown: "已清除默认模型，新会话使用 Pi 默认模型。" },
      { markdown: "当前会话沿用原模型，发送 /new 后可使用 Pi 默认模型。" },
    ],
  });
}

const STREAMING_USAGE = "用法：/streaming on|off，省略参数时查看当前设置。";

async function streamingReply(
  services: CommandServices,
  bot: Bot,
  message: InboundMessage,
): Promise<StructuredReply> {
  const argument = commandArgs(message)
    .split(/\s+/)
    .filter((part) => part !== "")[0];
  const enabled = bot.streaming !== false;

  if (argument === undefined) {
    return commandReply({
      title: "流式回复",
      fields: [
        { label: "当前", value: enabled ? "开启" : "关闭" },
        {
          label: "行为",
          value: enabled
            ? "一轮只创建一条卡片消息，内容持续更新，通知只在开头"
            : "整段回答生成完毕后一次性发出，通知落在结尾",
        },
      ],
      footer: STREAMING_USAGE,
    });
  }

  if (!bot.access.admins.includes(message.sender.id)) {
    return warningReply({
      title: "流式回复",
      sections: [{ markdown: "只有管理员可以切换流式回复。" }],
    });
  }

  const requested = argument === "on" ? true : argument === "off" ? false : undefined;

  if (requested === undefined) {
    return commandReply({ title: "流式回复", sections: [{ markdown: STREAMING_USAGE }] });
  }

  if (requested === enabled) {
    return commandReply({
      title: "流式回复",
      sections: [{ markdown: `流式回复已经是${requested ? "开启" : "关闭"}状态，无需切换。` }],
    });
  }

  if (requested && bot.cards === false) {
    return warningReply({
      title: "流式回复",
      sections: [{ markdown: "该 Bot 已关闭卡片，流式回复无法启用。先开启卡片再试。" }],
    });
  }

  await services.switchStreaming(bot.id, requested);

  return successReply({
    title: "流式回复",
    sections: [
      { markdown: `已${requested ? "开启" : "关闭"}流式回复，下一个回合生效。` },
      {
        markdown: requested
          ? "整轮回答在一张卡片里持续更新，通知只在回合开始时出现。"
          : "回答生成完毕后一次性发出，通知落在结尾。",
      },
    ],
  });
}

async function modelListReply(
  services: CommandServices,
  bot: Bot,
  targetKey: string,
): Promise<StructuredReply> {
  const handle = services.router.getHandle(targetKey);
  const current = handle?.model;
  const catalog = await services.modelCatalog();
  const fields = [
    {
      label: "当前会话模型",
      value: current === undefined ? "未建立会话" : formatModel(current),
    },
    { label: "Bot 默认模型", value: bot.model === undefined ? "Pi 默认" : formatModel(bot.model) },
  ];

  if (catalog.available.length === 0) {
    return commandReply({
      title: "模型",
      fields,
      sections: [
        {
          markdown: "本机没有可用模型，请检查 Pi 的 auth.json 与 models.json。",
        },
      ],
      footer: MODEL_USAGE,
    });
  }

  const lines = catalog.credentialsConfigured ? [] : ["未检测到凭据配置，下面列出本机注册的模型。"];

  for (const [provider, ids] of groupByProvider(catalog.available)) {
    const shown = ids.slice(0, 10);
    const rest = ids.length - shown.length;
    const suffix = rest > 0 ? ` …（还有 ${rest} 个）` : "";
    lines.push(`**${provider}**　${shown.join("，")}${suffix}`);
  }

  return commandReply({
    title: "模型",
    fields,
    sections: [{ title: "可用模型", markdown: lines.join("\n") }],
    footer: MODEL_USAGE,
  });
}

function unavailableModelReply(requested: ModelRef, catalog: ModelCatalog): StructuredReply {
  const model = formatModel(requested);
  const providerKnown = catalog.providers.includes(requested.provider);
  let hint: string;

  if (!providerKnown) {
    const providers = [...new Set(catalog.available.map((entry) => entry.provider))];
    hint =
      providers.length === 0
        ? "本机没有可用 provider，请检查 Pi 的 auth.json 与 models.json。"
        : `可用 provider：${providers.join("，")}`;
  } else {
    const ids = catalog.registered
      .filter((entry) => entry.provider === requested.provider)
      .map((entry) => entry.id);

    hint = `${requested.provider} 的可用模型：${ids.join("，")}`;
  }

  return errorReply({
    title: "模型不可用",
    fields: [{ label: "请求的模型", value: model }],
    sections: [{ markdown: hint }],
  });
}

function groupByProvider(models: readonly ModelRef[]): Map<string, string[]> {
  const groups = new Map<string, string[]>();

  for (const model of models) {
    const ids = groups.get(model.provider) ?? [];
    ids.push(model.id);
    groups.set(model.provider, ids);
  }

  return groups;
}

function parseModelRef(argument: string): ModelRef | undefined {
  const parts = argument.split("/");

  if (parts.length !== 2) {
    return undefined;
  }

  const [provider, id] = parts;

  if (provider === undefined || id === undefined) {
    return undefined;
  }

  if (!PROVIDER_PATTERN.test(provider) || !MODEL_ID_PATTERN.test(id)) {
    return undefined;
  }

  return { provider, id };
}

function formatModel(model: ModelRef): string {
  return `${model.provider}/${model.id}`;
}

/** 历史消息内容的最大展示长度。 */
const HISTORY_CONTENT_LIMIT = 200;
const HISTORY_DEFAULT_LIMIT = 10;
const HISTORY_MAX_LIMIT = 30;
const HISTORY_USAGE = `用法：/history [1-${HISTORY_MAX_LIMIT}]，默认 ${HISTORY_DEFAULT_LIMIT} 条`;

const WORKSPACE_MAX_LENGTH = 4096;
const WORKSPACE_USAGE = "用法：/workspace <绝对路径或 ~/路径>，/workspace default";

async function workspaceReply(
  services: CommandServices,
  bot: Bot,
  message: InboundMessage,
  targetKey: string,
): Promise<StructuredReply> {
  const argument = commandArgs(message);
  const chatKey = deliveryChatKey(message.target);
  const override = services.state.workspaces.findByChatKey(chatKey);

  if (argument === "") {
    return commandReply({
      title: "工作区",
      fields: [
        { label: "当前工作区", value: override?.workspace ?? bot.workspace },
        { label: "Bot 默认工作区", value: bot.workspace },
      ],
      footer: WORKSPACE_USAGE,
    });
  }

  if (!bot.access.admins.includes(message.sender.id)) {
    return warningReply({
      title: "工作区",
      sections: [{ markdown: "只有管理员可以切换工作区。" }],
    });
  }

  const busy = busyReply(services, targetKey);

  if (argument === "default") {
    if (busy !== undefined) return busy;

    // 设置为 Bot 默认工作区，通过删除聊天级记录表示该设置。
    services.deleteWorkspace(chatKey);
    services.router.evict(targetKey);

    return successReply({
      title: "工作区",
      sections: [{ markdown: `已恢复 Bot 默认工作区：${bot.workspace}。` }],
    });
  }

  if (argument.length > WORKSPACE_MAX_LENGTH) {
    return warningReply({
      title: "工作区",
      sections: [{ markdown: `工作区路径长度不能超过 ${WORKSPACE_MAX_LENGTH}。` }],
    });
  }

  if (!argument.startsWith("/") && !argument.startsWith("~/")) {
    return warningReply({
      title: "工作区",
      sections: [{ markdown: "工作区必须是绝对路径或 ~/ 开头的路径。" }],
    });
  }

  const workspace = resolveWorkspacePath(argument);
  const directory = await isDirectory(workspace);

  if (!directory) {
    return warningReply({
      title: "工作区",
      sections: [{ markdown: `工作区必须是已存在的目录：${workspace}` }],
    });
  }

  if (busy !== undefined) return busy;

  await services.setWorkspace(chatKey, workspace);
  services.router.evict(targetKey);

  return successReply({
    title: "工作区",
    sections: [
      { markdown: `已切换工作区：${workspace}。` },
      { markdown: "下一条消息将按新工作区打开当前会话文件。" },
    ],
  });
}

const INIT_USAGE = "用法：/init <工作区描述>";

/** 生成工作区 AGENTS.md，文件已存在时不追加也不覆盖。 */
async function initReply(
  services: CommandServices,
  bot: Bot,
  message: InboundMessage,
  targetKey: string,
): Promise<StructuredReply> {
  const description = commandArgs(message);

  if (description === "") {
    return commandReply({
      title: "初始化工作区",
      sections: [{ markdown: INIT_USAGE }],
    });
  }

  if (!bot.access.admins.includes(message.sender.id)) {
    return warningReply({
      title: "初始化工作区",
      sections: [{ markdown: "只有管理员可以生成 AGENTS.md。" }],
    });
  }

  const busy = busyReply(services, targetKey);
  if (busy !== undefined) {
    return busy;
  }

  const chatKey = deliveryChatKey(message.target);
  const workspace = services.state.workspaces.findByChatKey(chatKey)?.workspace ?? bot.workspace;
  const directory = await isDirectory(workspace);

  if (!directory) {
    return warningReply({
      title: "初始化工作区",
      sections: [{ markdown: `工作区必须是已存在的目录：${workspace}` }],
    });
  }

  const filePath = join(workspace, "AGENTS.md");
  let file: Awaited<ReturnType<typeof open>>;

  try {
    file = await open(filePath, "wx");
  } catch (error) {
    if (isExistingFile(error)) {
      return warningReply({
        title: "初始化工作区",
        sections: [{ markdown: `AGENTS.md 文件已存在，未做修改：${filePath}` }],
      });
    }

    throw error;
  }

  try {
    await file.writeFile(renderAgentsFile(description), "utf8");
  } finally {
    await file.close();
  }

  services.router.evict(targetKey);

  return successReply({
    title: "初始化工作区",
    sections: [
      { markdown: `已生成工作区文件：${filePath}。` },
      { markdown: "下一条消息将按新的 AGENTS.md 重新打开当前会话文件。" },
    ],
  });
}

/** 生成 AGENTS.md 内容：一级标题与管理员提供的描述。 */
export function renderAgentsFile(description: string): string {
  return `# AGENTS.md\n\n${description}\n`;
}

function isExistingFile(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === "EEXIST";
}

/** 会话忙碌或队列非空时返回拒绝回复。 */
function busyReply(services: CommandServices, targetKey: string): StructuredReply | undefined {
  const handle = services.router.getHandle(targetKey);
  const queued = services.state.turns
    .listByTarget(targetKey)
    .filter((turn) => turn.state === "queued").length;
  const running = runningTurnId(services, targetKey) !== undefined;

  return handle?.isBusy === true || running || queued > 0
    ? warningReply({
        title: "工作区",
        sections: [{ markdown: "当前会话正在执行或队列中有消息，暂时无法切换工作区。" }],
      })
    : undefined;
}

/** 检查路径存在且为目录；路径缺失按不存在处理。 */
async function isDirectory(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isDirectory();
  } catch (error) {
    if (isMissingPath(error)) return false;

    throw error;
  }
}

/** 查看当前会话最近的消息，不调用模型。 */
async function historyReply(
  services: CommandServices,
  bot: Bot,
  message: InboundMessage,
  targetKey: string,
): Promise<StructuredReply> {
  const argument = commandArgs(message)
    .split(/\s+/)
    .filter((part) => part !== "")[0];
  let limit = HISTORY_DEFAULT_LIMIT;

  if (argument !== undefined) {
    const parsed = Number(argument);

    if (!Number.isInteger(parsed) || parsed < 1 || parsed > HISTORY_MAX_LIMIT) {
      return commandReply({ title: "会话历史", sections: [{ markdown: HISTORY_USAGE }] });
    }

    limit = parsed;
  }

  if (services.state.bindings.findByTargetKey(targetKey) === undefined) {
    return commandReply({
      title: "会话历史",
      sections: [{ markdown: "当前没有已建立的会话，发送消息后会自动创建。" }],
    });
  }

  const handle = await services.router.resolve(bot, message);
  const entries = handle.history(limit);

  if (entries.length === 0) {
    return commandReply({
      title: "会话历史",
      sections: [{ markdown: "当前会话还没有消息。" }],
    });
  }

  const lines = entries.map(
    (entry) =>
      `**${formatHistoryTime(entry.timestamp)}** ${roleLabel(entry.role)}：${truncate(entry.content)}`,
  );

  return commandReply({
    title: `最近 ${entries.length} 条消息`,
    sections: [{ markdown: lines.join("\n") }],
    footer: HISTORY_USAGE,
  });
}

/** 管理员管理当前聊天的定时任务，不进入模型。 */
async function jobReply(
  services: CommandServices,
  bot: Bot,
  message: InboundMessage,
  targetKey: string,
): Promise<StructuredReply> {
  if (!bot.access.admins.includes(message.sender.id)) {
    return warningReply({
      title: "定时任务",
      sections: [{ markdown: "只有 Bot 管理员可以管理定时任务。" }],
    });
  }

  const [action = "list", id] = commandArgs(message)
    .split(/\s+/)
    .filter((part) => part !== "");

  if (action === "list") {
    const jobs = services.schedule.listForTarget(targetKey);

    if (jobs.length === 0) {
      return commandReply({
        title: "定时任务",
        sections: [{ markdown: "当前聊天没有定时任务。" }],
      });
    }

    return commandReply({
      title: "定时任务",
      entries: {
        rows: jobs.map((job) => ({
          label: job.title,
          value: `${job.id}  ${job.status}  ${job.expression}（${job.timezone}）  失败 ${job.failureCount} 次`,
        })),
      },
      footer: "用法：/job list|pause|resume|remove [id]",
    });
  }

  if (id === undefined) {
    return warningReply({
      title: "定时任务",
      sections: [{ markdown: "用法：/job list|pause|resume|remove [id]" }],
    });
  }

  const job = services.schedule.find(id);

  if (job === undefined) {
    return warningReply({
      title: "定时任务",
      sections: [{ markdown: `定时任务不存在：${id}` }],
    });
  }

  if (targetKeyOf(job) !== targetKey) {
    return warningReply({
      title: "定时任务",
      sections: [{ markdown: `定时任务不属于当前聊天：${id}` }],
    });
  }

  try {
    switch (action) {
      case "pause": {
        const paused = services.schedule.pause(job.id);

        return successReply({
          title: "定时任务",
          sections: [{ markdown: `已暂停 ${paused.title}（${paused.id}）。` }],
        });
      }
      case "resume": {
        const resumed = services.schedule.resume(job.id);

        return successReply({
          title: "定时任务",
          sections: [
            {
              markdown: `已恢复 ${resumed.title}（${resumed.id}），下次执行 ${formatOptionalDisplayTimestamp(resumed.nextRunAt, resumed.timezone) ?? "无"}。`,
            },
          ],
        });
      }
      case "remove": {
        services.schedule.remove(job.id);

        return successReply({
          title: "定时任务",
          sections: [{ markdown: `已删除 ${job.title}（${job.id}）。` }],
        });
      }
      default:
        return warningReply({
          title: "定时任务",
          sections: [{ markdown: "用法：/job list|pause|resume|remove [id]" }],
        });
    }
  } catch (error) {
    if (error instanceof JobError) {
      return warningReply({ title: "定时任务", sections: [{ markdown: error.message }] });
    }

    throw error;
  }
}

function roleLabel(role: "user" | "assistant" | "tool"): string {
  switch (role) {
    case "user":
      return "用户";
    case "assistant":
      return "助手";
    case "tool":
      return "工具";
  }
}

/** 本地时间 HH:MM（默认 UTC+8）。 */
function formatHistoryTime(timestamp: number): string {
  return formatDisplayTimeShort(timestamp);
}

function truncate(content: string): string {
  return content.length > HISTORY_CONTENT_LIMIT
    ? `${content.slice(0, HISTORY_CONTENT_LIMIT)}…（已截断）`
    : content;
}
