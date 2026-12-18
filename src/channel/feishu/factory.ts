import type { ChannelAdapterFactory } from "../../core/contracts/index.ts";
import { type FeishuAdapterOptions, FeishuChannelAdapter } from "./adapter.ts";

export const FEISHU_CHANNEL_ID = "feishu";

/** 静态注册表中的飞书渠道工厂。 */
export function createFeishuChannelFactory(options: FeishuAdapterOptions): ChannelAdapterFactory {
  return {
    channel: FEISHU_CHANNEL_ID,
    create: (bot, credentials) => new FeishuChannelAdapter(bot, credentials, options),
  };
}
