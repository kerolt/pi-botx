import type { CardBlock } from "../contracts/blocks.ts";
import type { InteractionRequest } from "../contracts/interaction.ts";
import type { DeliveryTarget } from "../contracts/target.ts";
import type { RuntimeEvent } from "../runtime/events.ts";

export type TurnTerminalState = "succeeded" | "failed" | "cancelled";

/** 网关对外事件。运行时事件附带 turnId 与 targetKey 后输出。 */
export type GatewayEvent =
  | { type: "turn_started"; turnId: string; targetKey: string; botId: string }
  | { type: "turn_event"; turnId: string; targetKey: string; event: RuntimeEvent }
  /**
   * 命令回合的卡片回复。流式渠道不为此类回合创建流，
   * 投递层直接发送整张卡片。
   */
  | {
      type: "turn_card";
      turnId: string;
      targetKey: string;
      botId: string;
      card: CardBlock;
      /** 渠道不支持卡片时使用的纯文本。 */
      fallbackText: string;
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
      text: string;
      /** 命令卡片，渠道不支持卡片时发送 `text`。 */
      card?: CardBlock;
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
      fallbackText: string;
      turnId?: string;
      replyToMessageId?: string;
    };

export type GatewayEventListener = (event: GatewayEvent) => void;
