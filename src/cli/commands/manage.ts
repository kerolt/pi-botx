import { createInterface } from "node:readline/promises";
import qrcode from "qrcode-terminal";
import type { PiImPaths } from "../../core/config/paths.ts";
import { readPiImConfigOrDefault } from "../../core/config/store.ts";
import type { ChannelOnboarding } from "../../core/contracts/channel.ts";
import type { ReloadResult } from "../../core/control/types.ts";
import { loadPersonas } from "../../core/persona/loader.ts";
import { channelOnboardings } from "../channels.ts";
import { controlRequest, isControlUnavailable } from "../client.ts";
import { type CliIo, printJson } from "../io.ts";
import {
  addRegisteredBot,
  createPersona,
  findBoundBotId,
  type MutationResult,
  rebindOnboardedBot,
  removeBot,
  removePersona,
  updatePersona,
} from "../management.ts";
import { printFields } from "./common.ts";

export interface MutationCommandOptions {
  paths: PiImPaths;
  json: boolean;
  io: CliIo;
}

export interface BotAddOptions {
  paths: PiImPaths;
  io: CliIo;
  channel?: string;
  botId?: string;
  name?: string;
  persona?: string;
  workspace?: string;
  socketPath?: string;
}

/**
 * 扫码添加 Bot：同一个平台应用已经绑定时改写它的凭据，
 * 否则新增一个 Bot，并让运行中的服务重读配置。
 */
export async function botAddCommand(options: BotAddOptions): Promise<void> {
  const onboarding = await chooseOnboarding(options.io, options.channel);
  const controller = new AbortController();
  const stop = (): void => controller.abort();
  process.once("SIGINT", stop);
  try {
    const registration = await onboarding.register({
      signal: controller.signal,
      onQRCodeReady: ({ url, expireIn }) => {
        options.io.stdout(
          `请扫码选择已有 ${onboarding.label} 应用或创建新应用，二维码有效期 ${expireIn} 秒。`,
        );
        if (process.stdin.isTTY === true) qrcode.generate(url, { small: true });
        options.io.stdout(`注册链接：${url}`);
      },
      onStatusChange: (info) => {
        if (
          info.status === "polling" ||
          info.status === "slow_down" ||
          info.status === "domain_switched"
        ) {
          options.io.stderr(
            `扫码状态：${info.status}${info.interval === undefined ? "" : `，下一次轮询 ${info.interval} 秒`}`,
          );
        }
      },
    });
    const bound = await findBoundBotId(options.paths, onboarding, registration.applicationId);

    if (bound !== undefined) {
      const rebound = await rebindOnboardedBot(options.paths, {
        id: bound,
        onboarding,
        registration,
      });

      options.io.stdout(
        `应用 ${registration.applicationId} 已绑定 Bot ${rebound.id}，凭据已更新为本次扫码的对象。`,
      );
      await reportReload(options);

      if (onboarding.connectionHint !== undefined) options.io.stdout(onboarding.connectionHint);
      return;
    }

    const persona = await choosePersona(options.paths, options.io, options.persona);
    const id = await chooseBotId(
      options.paths,
      options.io,
      registration.suggestedBotId,
      options.botId,
    );
    const name =
      options.name ??
      (process.stdin.isTTY === true ? await prompt("Bot 名称", "Pi 助手") : "Pi 助手");
    const result = await addRegisteredBot(options.paths, {
      onboarding,
      id,
      name,
      personaId: persona,
      ...(options.workspace === undefined ? {} : { workspace: options.workspace }),
      registration,
      signal: controller.signal,
    });

    options.io.stdout(`已添加 Bot ${result.id}。`);
    await reportReload(options);

    if (onboarding.connectionHint !== undefined) options.io.stdout(onboarding.connectionHint);
  } finally {
    process.off("SIGINT", stop);
  }
}

/** 让运行中的控制服务加载新配置，服务未运行时提示启动方式。 */
async function reportReload(options: { io: CliIo; socketPath?: string }): Promise<void> {
  if (options.socketPath === undefined) return;

  let reload: ReloadResult;

  try {
    reload = await controlRequest<ReloadResult>(options.socketPath, "/v1/reload", {
      method: "POST",
    });
  } catch (error) {
    if (!isControlUnavailable(error)) throw error;

    options.io.stdout("配置已写入，请执行 pi-botx start 或 pi-botx run 载入新 Bot。");
    return;
  }

  for (const bot of reload.bots) {
    const action = bot.updated === true ? "已更新" : "已加入";
    options.io.stdout(
      bot.error === undefined
        ? `运行中的服务${action} Bot ${bot.id}（${bot.channel}），连接状态 ${bot.state}。`
        : `运行中的服务${action} Bot ${bot.id}（${bot.channel}），连接失败：${bot.error}`,
    );
  }

  if (reload.personas.length > 0) {
    options.io.stdout(`运行中的服务已加入人格：${reload.personas.join("，")}。`);
  }

  if (reload.bots.length === 0 && reload.personas.length === 0) {
    options.io.stdout("运行中的服务没有需要重载的 Bot 或人格。");
  }
}

async function chooseOnboarding(io: CliIo, requested?: string): Promise<ChannelOnboarding> {
  const onboardings = channelOnboardings();

  if (requested !== undefined) {
    const onboarding = onboardings.find((candidate) => candidate.channel === requested);

    if (onboarding === undefined) throw new Error(`渠道不存在：${requested}`);

    return onboarding;
  }

  const first = onboardings[0];

  if (first === undefined) throw new Error("没有可用的渠道 onboarding");

  if (process.stdin.isTTY !== true) return first;

  const lines = onboardings
    .map((entry, index) => `${index + 1}. ${entry.channel}（${entry.label}）`)
    .join("\n");

  io.stdout(`可用渠道：\n${lines}`);

  const choice = await prompt("渠道编号", "1");
  const onboarding = onboardings[Number(choice) - 1];

  if (onboarding === undefined) throw new Error(`渠道编号无效：${choice}`);

  return onboarding;
}

/** 选择人格 ID：目录为空时使用 default，非 TTY 直接取第一项。 */
async function choosePersona(paths: PiImPaths, io: CliIo, requested?: string): Promise<string> {
  const personas = await loadPersonas(paths.personasDir);

  if (requested !== undefined) {
    if (!personas.has(requested) && personas.size > 0) throw new Error(`人格不存在：${requested}`);

    return requested;
  }

  if (personas.size === 0) return "default";

  const ids = [...personas.keys()];

  if (process.stdin.isTTY !== true) return ids[0] ?? "default";

  io.stdout(ids.map((id, index) => `${index + 1}. ${id}`).join("\n"));

  const choice = await prompt("人格编号", "1");
  const persona = ids[Number(choice) - 1];

  if (persona === undefined) throw new Error(`人格编号无效：${choice}`);

  return persona;
}

/** 选择 Bot ID：建议值非法或重复时在 TTY 上重新输入。 */
async function chooseBotId(
  paths: PiImPaths,
  io: CliIo,
  suggested: string,
  requested?: string,
): Promise<string> {
  const config = await readPiImConfigOrDefault(paths.configPath);
  let value = requested ?? suggested;
  let printed = false;

  while (!/^[a-z0-9][a-z0-9_-]*$/.test(value) || config.bots.some((bot) => bot.id === value)) {
    if (process.stdin.isTTY !== true) throw new Error(`Bot ID 无效或已存在：${value}`);

    if (!printed) {
      io.stderr(`Bot ID 无效或已存在：${value}`);
      printed = true;
    }

    value = await prompt("Bot ID", suggested);
  }

  return value;
}

/** 在终端读取一项输入，回车采用默认值。 */
async function prompt(label: string, defaultValue: string): Promise<string> {
  const readline = createInterface({ input: process.stdin, output: process.stderr });

  try {
    const value = await readline.question(`${label} [${defaultValue}]：`);
    return value.trim() || defaultValue;
  } finally {
    readline.close();
  }
}

/** 移除 Bot 配置，保留凭据与会话。 */
export async function botRemoveCommand(
  options: MutationCommandOptions & { id: string },
): Promise<void> {
  emit(options, await removeBot(options.paths, options.id));
}

/** 用 Markdown 文件创建人格。 */
export async function personaCreateCommand(
  options: MutationCommandOptions & { file: string },
): Promise<void> {
  emit(options, await createPersona(options.paths, { definitionPath: options.file }));
}

/** 用 Markdown 文件覆盖已有的人格。 */
export async function personaUpdateCommand(
  options: MutationCommandOptions & { id: string; file: string },
): Promise<void> {
  emit(
    options,
    await updatePersona(options.paths, { id: options.id, definitionPath: options.file }),
  );
}

export async function personaRemoveCommand(
  options: MutationCommandOptions & { id: string },
): Promise<void> {
  emit(options, await removePersona(options.paths, options.id));
}

function emit(options: MutationCommandOptions, result: MutationResult): void {
  if (options.json) {
    printJson(options.io, result);
    return;
  }
  printFields(options.io, [
    ["操作", result.action],
    ["ID", result.id],
    ["配置文件", result.configPath],
    ["人格文件", result.filePath],
    ["凭据文件", result.credentialsPath],
  ]);
  options.io.stdout("修改已写入持久配置，下次 pi-botx run 启动时生效。");
}
