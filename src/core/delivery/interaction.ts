import type {
  ChannelCapabilities,
  DeliveryTarget,
  InteractionRequest,
  OutboundMessage,
} from "../contracts/index.ts";

/** 交互提问的投递形态：支持卡片的渠道发卡片，其余发纯文本。 */
export type InteractionDelivery =
  | { kind: "card"; message: OutboundMessage }
  | { kind: "text"; text: string };

/**
 * 按渠道能力选择提问形态。卡片与纯文本只会产生一个，
 * 避免同一条提问发两次。
 */
export function interactionDeliveryOf(input: {
  request: InteractionRequest;
  target: DeliveryTarget;
  capabilities: ChannelCapabilities;
  fallbackText: string;
  replyToMessageId?: string;
  replyInThread?: boolean;
}): InteractionDelivery {
  const { request, target, capabilities } = input;

  if (!capabilities.cards || !capabilities.interactions.includes(request.input.kind)) {
    return { kind: "text", text: input.fallbackText };
  }

  const message: OutboundMessage = {
    target,
    blocks: [
      {
        kind: "interaction",
        requestId: request.requestId,
        prompt: request.prompt,
        input: request.input,
        ...(request.expiresAt === undefined ? {} : { expiresAt: request.expiresAt }),
      },
    ],
    ...(input.replyToMessageId === undefined ? {} : { replyToMessageId: input.replyToMessageId }),
    ...(input.replyInThread === true ? { replyInThread: true } : {}),
  };

  return { kind: "card", message };
}
