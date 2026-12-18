import type { DeliveryTarget } from "../contracts/target.ts";
import type { Bot } from "../domain/bot.ts";
import type { SessionBinding } from "../state/types.ts";
import { ControlError } from "./errors.ts";

export interface TargetRequest {
  botId: string;
  chatId: string;
  threadId?: string;
  tenantOrDomain?: string;
}

/**
 * 解析投递目标。显式传入 `tenantOrDomain` 时直接使用；
 * 否则按 botId、chatId 与可选 threadId 在会话绑定中查找，
 * 只接受唯一取值，并校验渠道与 Bot 当前渠道一致。
 */
export function resolveDeliveryTarget(input: {
  bots: readonly Bot[];
  bindings: readonly SessionBinding[];
  request: TargetRequest;
}): DeliveryTarget {
  const bot = input.bots.find((candidate) => candidate.id === input.request.botId);

  if (bot === undefined) {
    throw new ControlError(404, `Bot 不存在：${input.request.botId}`);
  }

  const base = {
    botId: bot.id,
    channel: bot.channel,
    chatId: input.request.chatId,
    ...(input.request.threadId === undefined ? {} : { threadId: input.request.threadId }),
  };

  if (input.request.tenantOrDomain !== undefined) {
    return { ...base, tenantOrDomain: input.request.tenantOrDomain };
  }

  const matches = input.bindings.filter(
    (binding) =>
      binding.botId === bot.id &&
      binding.chatId === input.request.chatId &&
      (input.request.threadId === undefined || binding.threadId === input.request.threadId),
  );
  const channels = [...new Set(matches.map((binding) => binding.channel))];

  if (channels.some((channel) => channel !== bot.channel)) {
    throw new ControlError(
      400,
      `目标渠道 ${channels.join("，")} 与 Bot 渠道 ${bot.channel} 不一致`,
    );
  }

  const tenants = [...new Set(matches.map((binding) => binding.tenantOrDomain))];

  if (tenants.length === 1) {
    return { ...base, tenantOrDomain: tenants[0] ?? "" };
  }

  if (tenants.length > 1) {
    throw new ControlError(
      400,
      `无法据此推导 tenantOrDomain：存在 ${tenants.length} 个取值，请显式传入`,
    );
  }

  throw new ControlError(400, "找不到对应的会话绑定，请显式传入 tenantOrDomain");
}
