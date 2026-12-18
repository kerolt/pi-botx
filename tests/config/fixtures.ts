import type { Bot } from "../../src/core/domain/bot.ts";

export const botConfig: Bot = {
  id: "support-bot",
  name: "支持机器人",
  channel: "feishu",
  credentialRef: "feishu-support",
  personaId: "support-engineer",
  model: { provider: "anthropic", id: "claude-sonnet-4-5" },
  workspace: "/home/kerolt/projects/pi/pi-im",
  access: {
    admins: ["ou_test_admin"],
    directUsers: ["ou_test_user"],
    groups: ["oc_test_group"],
    commands: { allow: ["/preset", "/persona"] },
    groupTrigger: { requireMention: true, respondToBots: false },
  },
  busyStrategy: "queue",
  enabled: true,
};
