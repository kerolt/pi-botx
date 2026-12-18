import type { InboundMessage } from "../contracts/message.ts";
import type { Bot } from "../domain/bot.ts";

/** 访问控制拒绝原因，属于业务拒绝，不抛异常。 */
export type AccessRejectionReason =
  | "sender_not_allowed"
  | "group_not_allowed"
  | "command_not_allowed"
  | "bot_message_not_allowed"
  | "mention_required";

export type AccessDecision =
  | { allowed: true }
  | { allowed: false; reason: AccessRejectionReason; detail: string };

export interface AccessOptions {
  /** 交互回答针对已发出的提问，不要求 @机器人 或直接回复。 */
  skipMentionCheck?: boolean;
}

/**
 * 按 Bot 的访问策略判断一条入站消息是否允许触发 Turn。
 * 管理员跳过白名单与命令权限检查，但仍需遵守机器人消息规则。
 */
export function evaluateAccess(
  bot: Bot,
  message: InboundMessage,
  options: AccessOptions = {},
): AccessDecision {
  const senderId = message.sender.id;
  const isAdmin = bot.access.admins.includes(senderId);

  if (message.sender.isBot && !bot.access.groupTrigger.respondToBots) {
    return reject("bot_message_not_allowed", `未允许响应 Bot 消息：${senderId}`);
  }

  if (message.conversation.type === "direct") {
    if (!isAdmin && !bot.access.directUsers.includes(senderId)) {
      return reject("sender_not_allowed", `私聊用户不在白名单：${senderId}`);
    }
  } else {
    if (!isAdmin && !bot.access.groups.includes(message.target.chatId)) {
      return reject("group_not_allowed", `群聊不在白名单：${message.target.chatId}`);
    }

    // 群聊命令与普通消息一样：必须 @机器人 或直接回复，
    // 命令自身携带经渠道确认的 via 时才视为满足。
    if (bot.access.groupTrigger.requireMention && options.skipMentionCheck !== true) {
      const satisfied =
        message.trigger.kind === "mention" ||
        message.trigger.kind === "reply" ||
        (message.trigger.kind === "command" &&
          (message.trigger.via === "mention" || message.trigger.via === "reply"));

      if (!satisfied) {
        return reject("mention_required", "群聊消息需要 @机器人 或直接回复");
      }
    }
  }

  return { allowed: true };
}

function reject(reason: AccessRejectionReason, detail: string): AccessDecision {
  return { allowed: false, reason, detail };
}
