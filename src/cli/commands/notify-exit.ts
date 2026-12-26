import { join } from "node:path";
import { loadCredentials } from "../../core/config/credentials.ts";
import type { PiImPaths } from "../../core/config/paths.ts";
import { loadPiImConfigMigrating } from "../../core/config/store.ts";
import {
  type ExitContext,
  exitContextFromEnv,
  type LifecycleNoticeReport,
  LifecycleNoticeService,
} from "../../core/lifecycle/index.ts";
import { StateStore } from "../../core/state/store.ts";
import { defaultChannelRegistry } from "../channels.ts";
import { type CliIo, printJson } from "../io.ts";
import type { ChannelRegistryFactory } from "../setup.ts";

export interface NotifyExitCommandOptions {
  paths: PiImPaths;
  json: boolean;
  io: CliIo;
  exitContext?: ExitContext;
  channelRegistry?: ChannelRegistryFactory;
  now?: () => Date;
  sendTimeoutMs?: number;
  totalTimeoutMs?: number;
}

/**
 * systemd `ExecStopPost` 退出提示入口。
 * 不导入 Pi SDK，读取最新配置与凭据，按状态库私聊记录发送退出提示后退出。
 */
export async function notifyExitCommand(
  options: NotifyExitCommandOptions,
): Promise<LifecycleNoticeReport> {
  const { config } = await loadPiImConfigMigrating(options.paths.configPath);
  const credentials = await loadCredentials(options.paths.credentialsPath);
  const state = StateStore.open({ path: join(options.paths.dataDir, "state.db") });
  const registry = (options.channelRegistry ?? defaultChannelRegistry)(options.paths);

  try {
    const service = new LifecycleNoticeService({
      config,
      credentials,
      state,
      registry,
      dataDir: options.paths.dataDir,
      ...(options.now === undefined ? {} : { now: options.now }),
      ...(options.sendTimeoutMs === undefined ? {} : { sendTimeoutMs: options.sendTimeoutMs }),
      ...(options.totalTimeoutMs === undefined ? {} : { totalTimeoutMs: options.totalTimeoutMs }),
      onWarning: (message) => {
        options.io.stderr(`[lifecycle] ${message}`);
      },
    });

    const report = await service.notifyExit(options.exitContext ?? exitContextFromEnv());

    if (options.json) {
      printJson(options.io, report);
    } else {
      const event = report.event;
      options.io.stdout(
        `退出提示：reason=${event.reason}，decision=${event.decision}，目标 ${event.targetCount}，成功 ${event.deliveredCount}，失败 ${event.failedCount}，未知 ${event.unknownCount}`,
      );
    }

    return report;
  } finally {
    state.close();
  }
}
