import { writeGracefulStopMarker } from "../../core/lifecycle/event.ts";
import { defaultChannelRegistry } from "../channels.ts";
import { type CliIo, printJson } from "../io.ts";
import { startAgentRuntime } from "../setup.ts";

export interface RunCommandOptions {
  agentDir?: string;
  dataDir?: string;
  json: boolean;
  io: CliIo;
}

/** 前台运行网关，收到 SIGINT 或 SIGTERM 后优雅关闭。 */
export async function runCommand(options: RunCommandOptions): Promise<void> {
  const runtime = await startAgentRuntime({
    ...(options.agentDir === undefined ? {} : { agentDir: options.agentDir }),
    ...(options.dataDir === undefined ? {} : { dataDir: options.dataDir }),
    channelRegistry: defaultChannelRegistry,
  });

  if (options.json) {
    printJson(options.io, { pid: process.pid, socketPath: runtime.socketPath });
  } else {
    options.io.stdout(`pimo 已启动，控制接口：${runtime.socketPath}`);
  }

  const signal = await waitForShutdown();
  options.io.stdout("正在停止 pimo");
  await runtime.stop();

  const invocationId =
    process.env.INVOCATION_ID === undefined || process.env.INVOCATION_ID.trim() === ""
      ? undefined
      : process.env.INVOCATION_ID.trim();

  await writeGracefulStopMarker(runtime.paths.dataDir, {
    ...(invocationId === undefined ? {} : { invocationId }),
    pid: process.pid,
    signal,
    stoppedAt: new Date().toISOString(),
  });
  options.io.stdout("pimo 已停止");
}

function waitForShutdown(): Promise<NodeJS.Signals> {
  return new Promise((resolve) => {
    const handleSignal = (signal: NodeJS.Signals): void => {
      process.off("SIGINT", handleSignal);
      process.off("SIGTERM", handleSignal);
      resolve(signal);
    };

    process.on("SIGINT", handleSignal);
    process.on("SIGTERM", handleSignal);
  });
}
