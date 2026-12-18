import type { StatusResponse } from "../../core/control/types.ts";
import { controlRequest } from "../client.ts";
import { printJson } from "../io.ts";
import { type ControlCommandOptions, commandPanelSummary } from "./common.ts";

export async function statusCommand(options: ControlCommandOptions): Promise<void> {
  const status = await controlRequest<StatusResponse>(options.socketPath, "/v1/status");

  if (options.json) {
    printJson(options.io, status);
    return;
  }

  const io = options.io;
  const channels = status.channels
    .map((channel) => `${channel.channel}（${channel.state}）`)
    .join("，");
  const queue = Object.entries(status.queue)
    .map(([state, count]) => `${state} ${count}`)
    .join("，");

  io.stdout(`网关：运行中，pid ${status.gateway.pid}`);
  io.stdout(`启动时间：${status.gateway.startedAt}`);
  io.stdout(`渠道：${channels === "" ? "无" : channels}`);

  for (const channel of status.channels) {
    const panel = commandPanelSummary(channel);

    if (panel !== undefined) io.stdout(`命令面板（${channel.botId}）：${panel}`);
  }

  io.stdout(`队列：${queue}`);
  io.stdout(
    `数据库：schema v${status.database.schemaVersion}，journal ${status.database.journalMode}`,
  );
  io.stdout(`会话绑定：${status.sessions.bindings}`);
  io.stdout(
    `定时任务：活动 ${status.jobs.active}，暂停 ${status.jobs.paused}，已完成 ${status.jobs.done}，执行中 ${status.jobs.running}`,
  );
}
