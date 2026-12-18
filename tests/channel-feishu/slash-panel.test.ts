import { describe, expect, it } from "vitest";
import { FeishuTransportError } from "../../src/channel/feishu/errors.ts";
import {
  reconcileSlashPanel,
  type SlashPanelEntry,
  type SlashPanelPort,
} from "../../src/channel/feishu/slash-panel.ts";
import type { ChannelCommandSpec } from "../../src/core/contracts/index.ts";

const HELP: ChannelCommandSpec = { name: "help", description: "查看命令列表" };
const STATUS: ChannelCommandSpec = { name: "status", description: "查看当前会话与队列状态" };

interface RecordedCall {
  action: string;
  args: string[];
}

interface PortOptions {
  entries?: SlashPanelEntry[];
  listError?: Error;
  createError?: (command: string) => Error | undefined;
  updateError?: (commandId: string) => Error | undefined;
  removeError?: (commandId: string) => Error | undefined;
}

function recordingPort(options: PortOptions = {}): {
  port: SlashPanelPort;
  calls: RecordedCall[];
} {
  const calls: RecordedCall[] = [];
  const entries = (options.entries ?? []).map((entry) => ({ ...entry }));

  const port: SlashPanelPort = {
    list: async () => {
      if (options.listError !== undefined) {
        throw options.listError;
      }

      calls.push({ action: "list", args: [] });

      return entries.map((entry) => ({ ...entry }));
    },
    create: async (command, description) => {
      calls.push({ action: "create", args: [command, description] });
      const error = options.createError?.(command);

      if (error !== undefined) {
        throw error;
      }

      entries.push({ command, commandId: `id-${command}`, description });
    },
    updateDescription: async (commandId, description) => {
      calls.push({ action: "update", args: [commandId, description] });
      const error = options.updateError?.(commandId);

      if (error !== undefined) {
        throw error;
      }

      const entry = entries.find((candidate) => candidate.commandId === commandId);
      if (entry !== undefined) {
        entry.description = description;
      }
    },
    remove: async (commandId) => {
      calls.push({ action: "remove", args: [commandId] });
      const error = options.removeError?.(commandId);

      if (error !== undefined) {
        throw error;
      }

      const index = entries.findIndex((candidate) => candidate.commandId === commandId);
      if (index >= 0) {
        entries.splice(index, 1);
      }
    },
  };

  return { port, calls };
}

describe("命令面板对账", () => {
  it("清单里缺少的命令被创建", async () => {
    const { port, calls } = recordingPort();

    const report = await reconcileSlashPanel(port, [HELP, STATUS]);

    expect(report).toEqual({
      added: ["help", "status"],
      updated: [],
      removed: [],
      failed: [],
    });
    expect(calls).toEqual([
      { action: "list", args: [] },
      { action: "create", args: ["help", HELP.description] },
      { action: "create", args: ["status", STATUS.description] },
    ]);
  });

  it("描述漂移的条目按 command_id 更新", async () => {
    const { port, calls } = recordingPort({
      entries: [
        { command: "help", commandId: "cmd-help", description: "旧说明" },
        { command: "status", commandId: "cmd-status", description: STATUS.description },
      ],
    });

    const report = await reconcileSlashPanel(port, [HELP, STATUS]);

    expect(report.updated).toEqual(["help"]);
    expect(report.added).toEqual([]);
    expect(calls).toEqual([
      { action: "list", args: [] },
      { action: "update", args: ["cmd-help", HELP.description] },
    ]);
  });

  it("清单外的手工命令被删除", async () => {
    const { port, calls } = recordingPort({
      entries: [
        { command: "help", commandId: "cmd-help", description: HELP.description },
        { command: "zzz_demo", commandId: "cmd-demo", description: "手工添加" },
      ],
    });

    const report = await reconcileSlashPanel(port, [HELP]);

    expect(report.removed).toEqual(["zzz_demo"]);
    expect(calls).toEqual([
      { action: "list", args: [] },
      { action: "remove", args: ["cmd-demo"] },
    ]);
  });

  it("单个条目失败不中断整轮", async () => {
    const { port } = recordingPort({
      entries: [{ command: "zzz_demo", commandId: "cmd-demo", description: "手工添加" }],
      createError: (command) => (command === "help" ? new Error("平台拒绝创建") : undefined),
      removeError: () => new Error("平台拒绝删除"),
    });

    const report = await reconcileSlashPanel(port, [HELP, STATUS]);

    expect(report.added).toEqual(["status"]);
    expect(report.removed).toEqual([]);
    expect(report.failed).toEqual([
      { command: "help", reason: "平台拒绝创建" },
      { command: "zzz_demo", reason: "平台拒绝删除" },
    ]);
  });

  it("列表读取失败直接抛出", async () => {
    const { port } = recordingPort({ listError: new Error("平台不可达") });

    await expect(reconcileSlashPanel(port, [HELP])).rejects.toThrow("平台不可达");
  });

  it("同名已存在的平台错误按无操作处理", async () => {
    const { port } = recordingPort({
      createError: (command) =>
        command === "help"
          ? new FeishuTransportError(
              "创建面板命令失败：command already exists（平台码 40000000）",
              {
                code: 40000000,
              },
            )
          : undefined,
    });

    const report = await reconcileSlashPanel(port, [HELP, STATUS]);

    expect(report.added).toEqual(["status"]);
    expect(report.failed).toEqual([]);
  });

  it("平台返回带前导斜杠的命令名也能匹配", async () => {
    const { port, calls } = recordingPort({
      entries: [{ command: "/help", commandId: "cmd-help", description: "旧说明" }],
    });

    const report = await reconcileSlashPanel(port, [HELP]);

    expect(report.updated).toEqual(["help"]);
    expect(calls).toContainEqual({ action: "update", args: ["cmd-help", HELP.description] });
  });
});
