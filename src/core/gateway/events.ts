import type { InteractionRequest } from "../contracts/interaction.ts";
import type { StructuredReply } from "../contracts/reply.ts";
import type { DeliveryTarget } from "../contracts/target.ts";
import type { RuntimeEvent } from "../runtime/events.ts";

export type TurnTerminalState = "succeeded" | "failed" | "cancelled";

/** 提示内容：纯文本或结构化回复，由投递层决定最终形态。 */
export type NoticeContent =
  | { kind: "text"; text: string }
  | { kind: "reply"; reply: StructuredReply };

/** 网关对外事件。运行时事件附带 turnId 与 targetKey 后输出。 */
export type GatewayEvent =
  | { type: "turn_started"; turnId: string; targetKey: string; botId: string }
  | { type: "turn_event"; turnId: string; targetKey: string; event: RuntimeEvent }
  /**
   * 命令回合的结构化回复。流式渠道不为此类回合创建流，
   * 投递层按渠道能力渲染为卡片或文本后直接发送。
   */
  | {
      type: "turn_reply";
      turnId: string;
      targetKey: string;
      botId: string;
      reply: StructuredReply;
    }
  | {
      type: "turn_finished";
      turnId: string;
      targetKey: string;
      state: TurnTerminalState;
      error?: string;
    }
  /** 不属于任何会话回合的回复（控制命令、交互提问与提示）。 */
  | {
      type: "notice";
      botId: string;
      targetKey: string;
      target: DeliveryTarget;
      content: NoticeContent;
      turnId?: string;
      replyToMessageId?: string;
    }
  /**
   * 交互提问。投递层按渠道能力选择卡片或纯文本，
   * 二者只会发送一个。
   */
  | {
      type: "interaction_request";
      botId: string;
      targetKey: string;
      target: DeliveryTarget;
      request: InteractionRequest;
      /** 渠道不支持卡片时使用的纯文本提问。 */
      text: string;
      turnId?: string;
      replyToMessageId?: string;
    };

export type GatewayEventListener = (event: GatewayEvent) => void;
