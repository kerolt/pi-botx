import { Command, CommanderError } from "commander";
import { type PiImPaths, resolvePiImPaths } from "../core/config/paths.ts";
import { controlSocketPath } from "../core/control/paths.ts";
import type { SystemdCommandOptions } from "./commands/service.ts";
import { type CliIo, systemIo } from "./io.ts";
import { readManifest } from "./manifest.ts";

/** 命令版本取自包自身 package.json，与发布版本只有一处来源。 */
export const CLI_VERSION = readManifest().version;

interface CommonOptions {
  json?: boolean;
  agentDir?: string;
  dataDir?: string;
  file?: string;
  credentials?: string;
}

/**
 * 运行 CLI。返回进程退出码，便于测试直接调用真实命令路径。
 * 参数与默认的 `process.argv` 分开，避免测试继承当前进程参数。
 */
export async function runCli(argv: readonly string[], io: CliIo = systemIo): Promise<number> {
  let exitCode = 0;

  try {
    await createProgram(io, (code) => {
      exitCode = code;
    }).parseAsync([...argv]);
  } catch (error) {
    if (error instanceof CommanderError) {
      // help 与 version 的退出码由 commander 给出，参数错误统一算作失败。
      if (error.code === "commander.helpDisplayed" || error.code === "commander.version") {
        return error.exitCode;
      }

      // 错误文本已由 commander 写进 io，这里只转换退出码。
      return error.exitCode === 0 ? 1 : error.exitCode;
    }

    io.stderr(error instanceof Error ? error.message : String(error));
    return 1;
  }

  return exitCode;
}

/**
 * 命令实现一律在 action 内用动态 import 载入，让 `--version`、`--help`
 * 与只走控制接口的命令不必支付 Pi SDK、飞书 SDK 与 typebox 的模块建立开销。
 */
function createProgram(io: CliIo, setExitCode: (code: number) => void): Command {
  const program = new Command();

  // 不直接退出进程，错误交给 runCli 转换为退出码。
  program.exitOverride();
  // 帮助与错误也写进同一个 io，测试与终端行为一致。
  program.configureOutput({
    writeOut: (text) => io.stdout(text),
    writeErr: (text) => io.stderr(text),
  });

  program
    .name("pimo")
    .description("pimo 网关与控制命令")
    .version(CLI_VERSION)
    .option("--agent-dir <dir>", "覆盖 PI_CODING_AGENT_DIR")
    .option("--data-dir <dir>", "覆盖 PI_IM_DATA_DIR");

  program
    .command("run")
    .description("前台运行网关")
    .option("--agent-dir <dir>", "覆盖 PI_CODING_AGENT_DIR")
    .option("--json", "JSON 输出")
    .action(async (options: CommonOptions) => {
      const { runCommand } = await import("./commands/run.ts");
      const resolvedAgentDir = agentDir(program, options.agentDir);
      const resolvedDataDir = dataDir(program, options.dataDir);

      await runCommand({
        ...(resolvedAgentDir === undefined ? {} : { agentDir: resolvedAgentDir }),
        ...(resolvedDataDir === undefined ? {} : { dataDir: resolvedDataDir }),
        json: options.json ?? false,
        io,
      });
    });

  program
    .command("notify-exit")
    .description("发送退出生命周期提示（供 systemd ExecStopPost 调用）")
    .option("--json", "JSON 输出")
    .action(async (options: CommonOptions) => {
      const { notifyExitCommand } = await import("./commands/notify-exit.ts");

      await notifyExitCommand({
        paths: selectedPaths(program, options),
        json: options.json ?? false,
        io,
      });
    });

  program
    .command("status")
    .description("查看网关状态")
    .option("--json", "JSON 输出")
    .action(async (options: CommonOptions) => {
      const { statusCommand } = await import("./commands/status.ts");

      await statusCommand({
        socketPath: currentSocketPath(program, options),
        json: options.json ?? false,
        io,
      });
    });

  program
    .command("doctor")
    .description("检查配置、凭据、数据库与运行时")
    .option("--json", "JSON 输出")
    .action(async (options: CommonOptions) => {
      const { doctorCommand } = await import("./doctor.ts");

      const code = await doctorCommand({
        paths: selectedPaths(program, options),
        json: options.json ?? false,
        io,
      });

      setExitCode(code);
    });

  program
    .command("start")
    .description("启动已安装的 systemd 用户服务")
    .option("--json", "JSON 输出")
    .action(async (options: CommonOptions) => {
      const { startCommand } = await import("./commands/service.ts");

      await startCommand(systemdOptions(program, options, io));
    });

  program
    .command("stop")
    .description("停止 systemd 用户服务")
    .option("--json", "JSON 输出")
    .action(async (options: CommonOptions) => {
      const { stopCommand } = await import("./commands/service.ts");

      await stopCommand(systemdOptions(program, options, io));
    });

  program
    .command("restart")
    .description("重启 systemd 用户服务")
    .option("--json", "JSON 输出")
    .action(async (options: CommonOptions) => {
      const { restartCommand } = await import("./commands/service.ts");

      await restartCommand(systemdOptions(program, options, io));
    });

  program
    .command("logs")
    .description("查看 journald 中的最近日志")
    .option("--lines <n>", "日志条数", "50")
    .option("--json", "JSON 输出")
    .action(async (options: CommonOptions & { lines?: string }) => {
      const { logsCommand } = await import("./commands/service.ts");
      const lines = parseLines(options.lines);

      await logsCommand({
        ...systemdOptions(program, options, io),
        ...(lines === undefined ? {} : { lines }),
      });
    });

  program
    .command("migrate")
    .description("从旧版 pi-im 迁移到 pimo")
    .action(async (options: CommonOptions) => {
      const { migrateCommand } = await import("./commands/service.ts");

      await migrateCommand(systemdOptions(program, options, io));
    });

  program
    .command("upgrade")
    .description("升级全局安装的 pimo")
    .option("--dry-run", "只输出将要执行的命令与重启计划")
    .option("--json", "JSON 输出")
    .action(async (options: CommonOptions & { dryRun?: boolean }) => {
      const { upgradeCommand } = await import("./commands/upgrade.ts");

      await upgradeCommand({
        paths: selectedPaths(program, options),
        json: options.json ?? false,
        dryRun: options.dryRun ?? false,
        io,
      });
    });

  const service = program.command("service").description("systemd 用户服务管理");

  service
    .command("install")
    .description("生成、启用并启动用户服务")
    .option("--json", "JSON 输出")
    .action(async (options: CommonOptions) => {
      const { serviceInstallCommand } = await import("./commands/service.ts");

      await serviceInstallCommand(systemdOptions(program, options, io));
    });

  service
    .command("status")
    .description("查看 systemd 服务状态")
    .option("--json", "JSON 输出")
    .action(async (options: CommonOptions) => {
      const { serviceStatusCommand } = await import("./commands/service.ts");

      await serviceStatusCommand(systemdOptions(program, options, io));
    });

  service
    .command("uninstall")
    .description("交互确认后停止并移除服务")
    .option("--json", "JSON 输出")
    .action(async (options: CommonOptions) => {
      const { serviceUninstallCommand } = await import("./commands/service.ts");

      await serviceUninstallCommand(systemdOptions(program, options, io));
    });

  program
    .command("send")
    .description("通过运行中的服务主动发送消息")
    .requiredOption("--bot <id>", "Bot ID")
    .requiredOption("--chat <chatId>", "聊天 ID")
    .option("--thread <threadId>", "话题 ID")
    .option("--tenant <tenantOrDomain>", "租户或域名")
    .option("--text <text>", "文本内容")
    .option("--text-file <path>", "从文件读取文本")
    .option("--image <path>", "图片附件，可重复", collect, [])
    .option("--file <path>", "文件附件，可重复", collect, [])
    .option("--json", "JSON 输出")
    .action(
      async (
        options: CommonOptions & {
          bot: string;
          chat: string;
          thread?: string;
          tenant?: string;
          text?: string;
          textFile?: string;
          image: string[];
          file: string[];
        },
      ) => {
        const { sendCommand } = await import("./commands/send.ts");

        await sendCommand({
          socketPath: currentSocketPath(program, options),
          bot: options.bot,
          chat: options.chat,
          ...(options.thread === undefined ? {} : { thread: options.thread }),
          ...(options.tenant === undefined ? {} : { tenant: options.tenant }),
          ...(options.text === undefined ? {} : { text: options.text }),
          ...(options.textFile === undefined ? {} : { textFile: options.textFile }),
          images: options.image,
          files: options.file,
          json: options.json ?? false,
          io,
        });
      },
    );

  const bot = program.command("bot").description("机器人管理");

  bot
    .command("list")
    .description("列出机器人")
    .option("--json", "JSON 输出")
    .action(async (options: CommonOptions) => {
      const { botListCommand } = await import("./commands/bot.ts");

      await botListCommand({
        paths: selectedPaths(program, options),
        socketPath: currentSocketPath(program, options),
        json: options.json ?? false,
        io,
      });
    });

  bot
    .command("show")
    .argument("<id>", "Bot ID")
    .description("查看机器人配置")
    .option("--json", "JSON 输出")
    .action(async (id: string, options: CommonOptions) => {
      const { botShowCommand } = await import("./commands/bot.ts");

      await botShowCommand({
        id,
        paths: selectedPaths(program, options),
        socketPath: currentSocketPath(program, options),
        json: options.json ?? false,
        io,
      });
    });

  bot
    .command("streaming")
    .argument("<id>", "Bot ID")
    .argument("<state>", "on 或 off")
    .description("切换流式回复，立即生效")
    .option("--json", "JSON 输出")
    .action(async (id: string, state: string, options: CommonOptions) => {
      const { botStreamingCommand } = await import("./commands/bot.ts");

      if (state !== "on" && state !== "off") {
        throw new Error("state 只接受 on 或 off");
      }

      await botStreamingCommand({
        id,
        streaming: state === "on",
        paths: selectedPaths(program, options),
        socketPath: currentSocketPath(program, options),
        json: options.json ?? false,
        io,
      });
    });

  bot
    .command("add")
    .description("扫码添加机器人，已绑定的应用改写它的凭据")
    .option("--channel <id>", "扫码渠道")
    .option("--bot-id <id>", "新增时的 Bot ID")
    .option("--name <name>", "新增时的 Bot 名称")
    .option("--persona <id>", "新增时的人格 ID")
    .option("--workspace <dir>", "Bot 工作区")
    .action(
      async (
        options: CommonOptions & {
          channel?: string;
          botId?: string;
          name?: string;
          persona?: string;
          workspace?: string;
        },
      ) => {
        const { botAddCommand } = await import("./commands/manage.ts");

        await botAddCommand({
          paths: selectedPaths(program, options),
          socketPath: currentSocketPath(program, options),
          ...(options.channel === undefined ? {} : { channel: options.channel }),
          ...(options.botId === undefined ? {} : { botId: options.botId }),
          ...(options.name === undefined ? {} : { name: options.name }),
          ...(options.persona === undefined ? {} : { persona: options.persona }),
          ...(options.workspace === undefined ? {} : { workspace: options.workspace }),
          io,
        });
      },
    );

  bot
    .command("remove")
    .argument("<id>", "Bot ID")
    .description("移除机器人配置")
    .option("--json", "JSON 输出")
    .action(async (id: string, options: CommonOptions) => {
      const { botRemoveCommand } = await import("./commands/manage.ts");

      await botRemoveCommand({
        id,
        paths: selectedPaths(program, options),
        json: options.json ?? false,
        io,
      });
    });

  bot
    .command("connect")
    .argument("<id>", "Bot ID")
    .description("运行期连接 Bot 渠道")
    .option("--json", "JSON 输出")
    .action(async (id: string, options: CommonOptions) => {
      const { botConnectCommand } = await import("./commands/bot.ts");

      await botConnectCommand({
        id,
        socketPath: currentSocketPath(program, options),
        json: options.json ?? false,
        io,
      });
    });

  bot
    .command("disconnect")
    .argument("<id>", "Bot ID")
    .description("运行期断开 Bot 渠道")
    .option("--json", "JSON 输出")
    .action(async (id: string, options: CommonOptions) => {
      const { botDisconnectCommand } = await import("./commands/bot.ts");

      await botDisconnectCommand({
        id,
        socketPath: currentSocketPath(program, options),
        json: options.json ?? false,
        io,
      });
    });

  bot
    .command("test")
    .argument("<id>", "Bot ID")
    .description("用真实凭据与网络检查 Bot 连接")
    .option("--json", "JSON 输出")
    .action(async (id: string, options: CommonOptions) => {
      const { botTestCommand } = await import("./commands/bot.ts");

      await botTestCommand({
        id,
        socketPath: currentSocketPath(program, options),
        json: options.json ?? false,
        io,
      });
    });

  const persona = program.command("persona").description("人格管理");

  persona
    .command("list")
    .description("列出 PersonaPreset")
    .option("--json", "JSON 输出")
    .action(async (options: CommonOptions) => {
      const { personaListCommand } = await import("./commands/persona.ts");

      await personaListCommand({
        paths: selectedPaths(program, options),
        socketPath: currentSocketPath(program, options),
        json: options.json ?? false,
        io,
      });
    });

  persona
    .command("show")
    .argument("<id>", "PersonaPreset ID")
    .description("查看 PersonaPreset")
    .option("--json", "JSON 输出")
    .action(async (id: string, options: CommonOptions) => {
      const { personaShowCommand } = await import("./commands/persona.ts");

      await personaShowCommand({
        id,
        paths: selectedPaths(program, options),
        socketPath: currentSocketPath(program, options),
        json: options.json ?? false,
        io,
      });
    });

  persona
    .command("create")
    .description("创建 PersonaPreset")
    .requiredOption("--file <path>", "人格 Markdown 文件")
    .option("--json", "JSON 输出")
    .action(async (options: CommonOptions) => {
      const { personaCreateCommand } = await import("./commands/manage.ts");

      await personaCreateCommand({
        paths: selectedPaths(program, options),
        file: requireOption(options.file, "--file"),
        json: options.json ?? false,
        io,
      });
    });

  persona
    .command("update")
    .argument("<id>", "PersonaPreset ID")
    .description("修改 PersonaPreset")
    .requiredOption("--file <path>", "人格 Markdown 文件")
    .option("--json", "JSON 输出")
    .action(async (id: string, options: CommonOptions) => {
      const { personaUpdateCommand } = await import("./commands/manage.ts");

      await personaUpdateCommand({
        id,
        paths: selectedPaths(program, options),
        file: requireOption(options.file, "--file"),
        json: options.json ?? false,
        io,
      });
    });

  persona
    .command("remove")
    .argument("<id>", "PersonaPreset ID")
    .description("删除 PersonaPreset")
    .option("--json", "JSON 输出")
    .action(async (id: string, options: CommonOptions) => {
      const { personaRemoveCommand } = await import("./commands/manage.ts");

      await personaRemoveCommand({
        id,
        paths: selectedPaths(program, options),
        json: options.json ?? false,
        io,
      });
    });

  const session = program.command("session").description("会话绑定");

  session
    .command("list")
    .description("列出会话绑定")
    .option("--json", "JSON 输出")
    .action(async (options: CommonOptions) => {
      const { sessionListCommand } = await import("./commands/session.ts");

      await sessionListCommand({
        socketPath: currentSocketPath(program, options),
        json: options.json ?? false,
        io,
      });
    });

  session
    .command("show")
    .argument("<id>", "投递目标键")
    .description("查看会话绑定")
    .option("--json", "JSON 输出")
    .action(async (id: string, options: CommonOptions) => {
      const { sessionShowCommand } = await import("./commands/session.ts");

      await sessionShowCommand({
        id,
        socketPath: currentSocketPath(program, options),
        json: options.json ?? false,
        io,
      });
    });

  session
    .command("bind")
    .description("把聊天绑定到已有 Pi 会话文件")
    .requiredOption("--bot <id>", "Bot ID")
    .requiredOption("--chat <chatId>", "聊天 ID")
    .requiredOption("--session <path>", "Pi 会话文件绝对路径")
    .option("--thread <threadId>", "话题 ID")
    .option("--tenant <tenantOrDomain>", "租户或域名")
    .option("--json", "JSON 输出")
    .action(
      async (
        options: CommonOptions & {
          bot: string;
          chat: string;
          session: string;
          thread?: string;
          tenant?: string;
        },
      ) => {
        const { sessionBindCommand } = await import("./commands/session.ts");

        await sessionBindCommand({
          socketPath: currentSocketPath(program, options),
          bot: options.bot,
          chat: options.chat,
          sessionFile: options.session,
          ...(options.thread === undefined ? {} : { thread: options.thread }),
          ...(options.tenant === undefined ? {} : { tenant: options.tenant }),
          json: options.json ?? false,
          io,
        });
      },
    );

  session
    .command("unbind")
    .description("解除会话绑定")
    .requiredOption("--bot <id>", "Bot ID")
    .requiredOption("--chat <chatId>", "聊天 ID")
    .option("--thread <threadId>", "话题 ID")
    .option("--tenant <tenantOrDomain>", "租户或域名")
    .option("--json", "JSON 输出")
    .action(
      async (
        options: CommonOptions & {
          bot: string;
          chat: string;
          thread?: string;
          tenant?: string;
        },
      ) => {
        const { sessionUnbindCommand } = await import("./commands/session.ts");

        await sessionUnbindCommand({
          socketPath: currentSocketPath(program, options),
          bot: options.bot,
          chat: options.chat,
          ...(options.thread === undefined ? {} : { thread: options.thread }),
          ...(options.tenant === undefined ? {} : { tenant: options.tenant }),
          json: options.json ?? false,
          io,
        });
      },
    );

  const job = program.command("job").description("定时任务管理");

  job
    .command("list")
    .description("列出定时任务")
    .option("--bot <id>", "只看某个 Bot")
    .option("--json", "JSON 输出")
    .action(async (options: CommonOptions & { bot?: string }) => {
      const { jobListCommand } = await import("./commands/job.ts");

      await jobListCommand({
        socketPath: currentSocketPath(program, options),
        ...(options.bot === undefined ? {} : { bot: options.bot }),
        json: options.json ?? false,
        io,
      });
    });

  job
    .command("show")
    .argument("<id>", "任务 ID")
    .description("查看定时任务")
    .option("--json", "JSON 输出")
    .action(async (id: string, options: CommonOptions) => {
      const { jobShowCommand } = await import("./commands/job.ts");

      await jobShowCommand({
        id,
        socketPath: currentSocketPath(program, options),
        json: options.json ?? false,
        io,
      });
    });

  job
    .command("add")
    .description("创建定时任务")
    .requiredOption("--bot <id>", "Bot ID")
    .requiredOption("--chat <chatId>", "聊天 ID")
    .requiredOption("--title <title>", "任务标题")
    .requiredOption("--expression <expr>", "五段 cron 或一次性 ISO 时间点")
    .option("--thread <threadId>", "话题 ID")
    .option("--tenant <tenantOrDomain>", "租户或域名")
    .option("--kind <kind>", "agent 或 command")
    .option("--prompt <text>", "agent 任务的 prompt")
    .option("--prompt-file <path>", "从文件读取 prompt")
    .option("--command <command>", "command 任务的 shell 命令")
    .option("--model <provider/id>", "任务模型")
    .option("--timezone <tz>", "IANA 时区")
    .option("--catch-up <minutes>", "补跑窗口，单位分钟")
    .option("--delivery <form>", "markdown 或 card，省略时为 markdown")
    .option("--json", "JSON 输出")
    .action(
      async (
        options: CommonOptions & {
          bot: string;
          chat: string;
          title: string;
          expression: string;
          thread?: string;
          tenant?: string;
          kind?: string;
          prompt?: string;
          promptFile?: string;
          command?: string;
          model?: string;
          timezone?: string;
          catchUp?: string;
          delivery?: string;
        },
      ) => {
        const { jobAddCommand } = await import("./commands/job.ts");
        const kind = parseKind(options.kind);
        const delivery = parseDelivery(options.delivery);
        const catchUp = parseNumber(options.catchUp, "--catch-up");

        await jobAddCommand({
          socketPath: currentSocketPath(program, options),
          bot: options.bot,
          chat: options.chat,
          title: options.title,
          expression: options.expression,
          ...(options.thread === undefined ? {} : { thread: options.thread }),
          ...(options.tenant === undefined ? {} : { tenant: options.tenant }),
          ...(kind === undefined ? {} : { kind }),
          ...(options.prompt === undefined ? {} : { prompt: options.prompt }),
          ...(options.promptFile === undefined ? {} : { promptFile: options.promptFile }),
          ...(options.command === undefined ? {} : { command: options.command }),
          ...(options.model === undefined ? {} : { model: options.model }),
          ...(options.timezone === undefined ? {} : { timezone: options.timezone }),
          ...(catchUp === undefined ? {} : { catchUp }),
          ...(delivery === undefined ? {} : { delivery }),
          json: options.json ?? false,
          io,
        });
      },
    );

  job
    .command("update")
    .argument("<id>", "任务 ID")
    .description("修改定时任务")
    .option("--title <title>", "任务标题")
    .option("--prompt <text>", "agent 任务的 prompt")
    .option("--prompt-file <path>", "从文件读取 prompt")
    .option("--command <command>", "command 任务的 shell 命令")
    .option("--model <provider/id>", "任务模型")
    .option("--expression <expr>", "五段 cron 或一次性 ISO 时间点")
    .option("--timezone <tz>", "IANA 时区")
    .option("--catch-up <minutes>", "补跑窗口，单位分钟")
    .option("--delivery <form>", "markdown 或 card，省略时保持原值")
    .option("--json", "JSON 输出")
    .action(
      async (
        id: string,
        options: CommonOptions & {
          title?: string;
          prompt?: string;
          promptFile?: string;
          command?: string;
          model?: string;
          expression?: string;
          timezone?: string;
          catchUp?: string;
          delivery?: string;
        },
      ) => {
        const { jobUpdateCommand } = await import("./commands/job.ts");
        const catchUp = parseNumber(options.catchUp, "--catch-up");
        const delivery = parseDelivery(options.delivery);

        await jobUpdateCommand({
          id,
          socketPath: currentSocketPath(program, options),
          ...(options.title === undefined ? {} : { title: options.title }),
          ...(options.prompt === undefined ? {} : { prompt: options.prompt }),
          ...(options.promptFile === undefined ? {} : { promptFile: options.promptFile }),
          ...(options.command === undefined ? {} : { command: options.command }),
          ...(options.model === undefined ? {} : { model: options.model }),
          ...(options.expression === undefined ? {} : { expression: options.expression }),
          ...(options.timezone === undefined ? {} : { timezone: options.timezone }),
          ...(catchUp === undefined ? {} : { catchUp }),
          ...(delivery === undefined ? {} : { delivery }),
          json: options.json ?? false,
          io,
        });
      },
    );

  for (const spec of [
    { name: "remove", description: "删除定时任务" },
    { name: "pause", description: "暂停定时任务" },
    { name: "resume", description: "恢复定时任务" },
    { name: "run", description: "立即执行一次" },
  ] as const) {
    job
      .command(spec.name)
      .argument("<id>", "任务 ID")
      .description(spec.description)
      .option("--json", "JSON 输出")
      .action(async (id: string, options: CommonOptions) => {
        const commands = await import("./commands/job.ts");
        const action = jobActionOf(spec.name);

        await action(commands, {
          id,
          socketPath: currentSocketPath(program, options),
          json: options.json ?? false,
          io,
        });
      });
  }

  job
    .command("history")
    .argument("<id>", "任务 ID")
    .description("查看运行记录")
    .option("--json", "JSON 输出")
    .action(async (id: string, options: CommonOptions) => {
      const { jobHistoryCommand } = await import("./commands/job.ts");

      await jobHistoryCommand({
        id,
        socketPath: currentSocketPath(program, options),
        json: options.json ?? false,
        io,
      });
    });

  return program;
}

/** 任务动作命令按名称映射到实现，保持动作与说明一一对应。 */
function jobActionOf(
  name: "remove" | "pause" | "resume" | "run",
): (
  commands: typeof import("./commands/job.ts"),
  options: { id: string; socketPath: string; json: boolean; io: CliIo },
) => Promise<void> {
  switch (name) {
    case "remove":
      return (commands, options) => commands.jobRemoveCommand(options);
    case "pause":
      return (commands, options) => commands.jobPauseCommand(options);
    case "resume":
      return (commands, options) => commands.jobResumeCommand(options);
    case "run":
      return (commands, options) => commands.jobRunCommand(options);
  }
}

function parseKind(value: string | undefined): "agent" | "command" | undefined {
  if (value === undefined) {
    return undefined;
  }

  if (value !== "agent" && value !== "command") {
    throw new Error(`--kind 只能是 agent 或 command：${value}`);
  }

  return value;
}

function parseDelivery(value: string | undefined): "markdown" | "card" | undefined {
  if (value === undefined) {
    return undefined;
  }

  if (value !== "markdown" && value !== "card") {
    throw new Error(`--delivery 只能是 markdown 或 card：${value}`);
  }

  return value;
}

function parseNumber(value: string | undefined, name: string): number | undefined {
  if (value === undefined) {
    return undefined;
  }

  const parsed = Number(value);

  if (!Number.isInteger(parsed) || parsed < 0) {
    throw new Error(`${name} 必须是非负整数：${value}`);
  }

  return parsed;
}

/** 解析本次调用的共享目录与数据目录，命令行选项优先于环境变量。 */
function selectedPaths(program: Command, options: CommonOptions): PiImPaths {
  const env = { ...process.env };
  const agentDirValue = agentDir(program, options.agentDir);
  const dataDirValue = dataDir(program, options.dataDir);

  if (agentDirValue !== undefined) env.PI_CODING_AGENT_DIR = agentDirValue;
  if (dataDirValue !== undefined) env.PI_IM_DATA_DIR = dataDirValue;

  return resolvePiImPaths(env);
}

function agentDir(program: Command, local: string | undefined): string | undefined {
  return local ?? program.opts<{ agentDir?: string }>().agentDir;
}

function dataDir(program: Command, local: string | undefined): string | undefined {
  return local ?? program.opts<{ dataDir?: string }>().dataDir;
}

function currentSocketPath(program: Command, options: CommonOptions): string {
  return controlSocketPath(selectedPaths(program, options).dataDir);
}

function systemdOptions(
  program: Command,
  options: CommonOptions,
  io: CliIo,
): SystemdCommandOptions {
  return {
    paths: selectedPaths(program, options),
    json: options.json ?? false,
    io,
  };
}

function parseLines(value: string | undefined): number | undefined {
  if (value === undefined) {
    return undefined;
  }

  const parsed = Number(value);

  if (!Number.isInteger(parsed) || parsed < 1) {
    throw new Error(`--lines 必须是正整数：${value}`);
  }

  return parsed;
}

function requireOption(value: string | undefined, name: string): string {
  if (value === undefined) {
    throw new Error(`缺少参数 ${name}`);
  }

  return value;
}

function collect(value: string, previous: string[]): string[] {
  return [...previous, value];
}
