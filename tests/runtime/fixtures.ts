import type { Bot } from "../../src/core/domain/bot.ts";
import type { PersonaPreset } from "../../src/core/domain/persona.ts";

export const targetKey = "support-bot\u0001feishu\u0001tenant-100\u0001oc_test\u0001";

export const persona: PersonaPreset = {
  id: "support-engineer",
  name: "支持工程师",
  systemPrompt: "你是负责构建问题的支持工程师，回答保持简洁。",
};

export function botFor(workspace: string, overrides: Partial<Bot> = {}): Bot {
  return {
    id: "support-bot",
    name: "支持机器人",
    channel: "feishu",
    credentialRef: "feishu-support",
    personaId: persona.id,
    workspace,
    access: {
      admins: ["ou_admin"],
      directUsers: ["ou_user"],
      groups: ["oc_test"],
      commands: { allow: ["/status"] },
      groupTrigger: { requireMention: true, respondToBots: false },
    },
    busyStrategy: "queue",
    enabled: true,
    ...overrides,
  };
}
