import type {
  ChannelCommandPanelReport,
  ChannelCommandSpec,
} from "../../core/contracts/channel.ts";

/** 平台已注册的一条面板命令，`command` 可能带前导斜杠。 */
export interface SlashPanelEntry {
  command: string;
  commandId: string;
  description?: string;
}

/** 面板读写的窄接口，适配器把传输层方法接进来。 */
export interface SlashPanelPort {
  list(): Promise<SlashPanelEntry[]>;
  create(command: string, description: string): Promise<void>;
  updateDescription(commandId: string, description: string): Promise<void>;
  remove(commandId: string): Promise<void>;
}

/** 平台在命令名重复时返回的平台码。 */
const ALREADY_EXISTS_CODE = 40000000;

/**
 * 把本地命令清单对账到平台面板：缺的创建，描述不同的更新，
 * 清单外的删除。单条失败不中断整轮，列表读取失败直接抛出。
 */
export async function reconcileSlashPanel(
  port: SlashPanelPort,
  desired: readonly ChannelCommandSpec[],
): Promise<ChannelCommandPanelReport> {
  const existing = await port.list();
  const current = new Map<string, SlashPanelEntry>();
  const report: ChannelCommandPanelReport = { added: [], updated: [], removed: [], failed: [] };
  const wanted = new Set<string>();

  for (const entry of existing) {
    current.set(panelName(entry.command), entry);
  }

  for (const spec of desired) {
    const name = panelName(spec.name);
    wanted.add(name);

    const entry = current.get(name);

    if (entry === undefined) {
      try {
        await port.create(name, spec.description);
        report.added.push(name);
      } catch (error) {
        if (!isSlashCommandExists(error)) {
          report.failed.push({ command: name, reason: messageOf(error) });
        }
      }
      continue;
    }

    if (entry.description === spec.description) {
      continue;
    }

    try {
      await port.updateDescription(entry.commandId, spec.description);
      report.updated.push(name);
    } catch (error) {
      report.failed.push({ command: name, reason: messageOf(error) });
    }
  }

  for (const [name, entry] of current) {
    if (wanted.has(name)) {
      continue;
    }

    try {
      await port.remove(entry.commandId);
      report.removed.push(name);
    } catch (error) {
      report.failed.push({ command: name, reason: messageOf(error) });
    }
  }

  return report;
}

/** 平台创建同名命令时返回的错误。 */
export function isSlashCommandExists(error: unknown): boolean {
  if (typeof error !== "object" || error === null) {
    return false;
  }

  const record = error as { code?: unknown; message?: unknown };

  return (
    record.code === ALREADY_EXISTS_CODE ||
    (typeof record.message === "string" && record.message.includes("command already exists"))
  );
}

/** 面板只认不带前导斜杠的命令名。 */
function panelName(command: string): string {
  return command.trim().replace(/^\//, "");
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
