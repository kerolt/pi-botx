import type { DeliveryReceipt } from "./delivery.ts";
import type { DeliveryTarget } from "./target.ts";

/** 生命周期提示。字段由 core 组装，渠道只负责转换成平台消息。 */
export interface LifecycleNotice {
  kind: "exit" | "start";
  reason: string;
  occurredAt: string;
  /** 平台无关的标题与正文行，渠道可按自身格式呈现。 */
  title: string;
  lines: string[];
}

/** 渠道提示客户端。不要求渠道已经连接。 */
export interface ChannelNoticeClient {
  send(target: DeliveryTarget, notice: LifecycleNotice): Promise<DeliveryReceipt>;
  close?(): Promise<void>;
}
