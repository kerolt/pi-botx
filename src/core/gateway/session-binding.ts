import type { SessionBinding } from "../state/types.ts";

/** 绑定已有 Pi 会话文件的请求。 */
export interface BindSessionInput {
  botId: string;
  chatId: string;
  threadId?: string;
  tenantOrDomain?: string;
  sessionFile: string;
}

/** 解除会话绑定的请求。 */
export interface UnbindSessionInput {
  botId: string;
  chatId: string;
  threadId?: string;
  tenantOrDomain?: string;
}

/** 绑定变更后的摘要，供控制接口与 CLI 输出。 */
export interface SessionBindingSummary {
  targetKey: string;
  botId: string;
  chatId: string;
  threadId?: string;
  personaId: string;
  sessionFile: string;
  workspace?: string;
}

export function bindingSummary(
  binding: SessionBinding,
  workspace: string | undefined,
): SessionBindingSummary {
  return {
    targetKey: binding.targetKey,
    botId: binding.botId,
    chatId: binding.chatId,
    ...(binding.threadId === undefined ? {} : { threadId: binding.threadId }),
    personaId: binding.personaId,
    sessionFile: binding.sessionFile,
    ...(workspace === undefined ? {} : { workspace }),
  };
}
