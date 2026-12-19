import type { ChannelToolkit } from "../../../core/contracts/index.ts";
import { createTopicHistoryTool } from "./topic-history.ts";

/** 飞书渠道工具集合，组合该渠道提供的全部工具。 */
export function createFeishuToolkit(): ChannelToolkit {
  return {
    createTools: (context) => [createTopicHistoryTool(context)],
  };
}
