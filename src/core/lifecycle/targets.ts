import type { ResolvedCredentials } from "../config/credentials.ts";
import {
  type DeliveryTarget,
  deliveryChatKey,
  parseDeliveryTargetKey,
} from "../contracts/target.ts";
import type { Bot } from "../domain/bot.ts";
import type { StateStore } from "../state/store.ts";

export interface ResolveLifecycleTargetsInput {
  bots: readonly Bot[];
  credentials: ResolvedCredentials;
  state: StateStore;
}

/**
 * 解析生命周期提示目标：仅自动发现状态库中与启用 Bot 交互过的用户私聊，
 * 排除群聊与话题，并按聊天级键去重。
 */
export function resolveLifecycleTargets(input: ResolveLifecycleTargetsInput): DeliveryTarget[] {
  const botsById = new Map(input.bots.map((bot) => [bot.id, bot]));
  const rawKeys = input.state.inboundEvents.listDistinctTargetKeysByConversationType("direct");
  const seenChats = new Set<string>();
  const targets: DeliveryTarget[] = [];

  for (const key of rawKeys) {
    let parsed: DeliveryTarget;

    try {
      parsed = parseDeliveryTargetKey(key);
    } catch {
      continue;
    }

    const bot = botsById.get(parsed.botId);

    if (bot === undefined || !bot.enabled) {
      continue;
    }

    if (parsed.channel !== bot.channel) {
      continue;
    }

    if (input.credentials[bot.credentialRef] === undefined) {
      continue;
    }

    const chatTarget: DeliveryTarget = {
      botId: parsed.botId,
      channel: parsed.channel,
      tenantOrDomain: parsed.tenantOrDomain,
      chatId: parsed.chatId,
    };
    const chatKey = deliveryChatKey(chatTarget);

    if (seenChats.has(chatKey)) {
      continue;
    }

    seenChats.add(chatKey);
    targets.push(chatTarget);
  }

  return targets;
}
