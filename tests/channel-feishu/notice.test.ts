import { LarkChannelError, type SendInput } from "@larksuiteoapi/node-sdk";
import { describe, expect, it } from "vitest";
import { createFeishuChannelFactory } from "../../src/channel/feishu/factory.ts";
import {
  buildFeishuNoticeInput,
  FeishuNoticeClient,
  noticeToneOf,
} from "../../src/channel/feishu/notice.ts";
import type { DeliveryTarget, LifecycleNotice } from "../../src/core/contracts/index.ts";
import type { Bot } from "../../src/core/domain/bot.ts";

function makeBot(overrides: Partial<Bot> = {}): Bot {
  return {
    id: "support-bot",
    name: "支持助手",
    channel: "feishu",
    credentialRef: "feishu-support",
    personaId: "support-engineer",
    workspace: "/tmp/workspace",
    access: {
      admins: ["ou_admin"],
      directUsers: ["ou_user"],
      groups: [],
      commands: { allow: ["*"] },
      groupTrigger: { requireMention: true, respondToBots: false },
    },
    busyStrategy: "queue",
    enabled: true,
    ...overrides,
  };
}

const TARGET: DeliveryTarget = {
  botId: "support-bot",
  channel: "feishu",
  tenantOrDomain: "tenant-1",
  chatId: "oc_dm_1",
};

const EXIT_CRASH_NOTICE: LifecycleNotice = {
  kind: "exit",
  reason: "crash",
  occurredAt: "2026-12-26T04:00:00.000Z",
  title: "PIMO 异常退出",
  lines: ["服务发生异常退出。", "退出原因：退出码 1"],
};

describe("飞书生命周期提示客户端", () => {
  it("工厂暴露 createNoticeClient 能力", () => {
    const factory = createFeishuChannelFactory({ mediaDir: "/tmp/media" });

    expect(typeof factory.createNoticeClient).toBe("function");

    const client = factory.createNoticeClient?.(makeBot(), {
      appId: "cli_test",
      appSecret: "sec_test",
    });

    expect(client).toBeDefined();
    return expect(client?.close?.()).resolves.toBeUndefined();
  });

  it("按事件语义选择卡片配色并尊重 bot.cards 开关", () => {
    expect(noticeToneOf({ ...EXIT_CRASH_NOTICE, kind: "start", reason: "normal_restart" })).toBe(
      "success",
    );
    expect(noticeToneOf({ ...EXIT_CRASH_NOTICE, reason: "graceful_stop" })).toBe("warning");
    expect(noticeToneOf(EXIT_CRASH_NOTICE)).toBe("error");

    const cardInput = buildFeishuNoticeInput(EXIT_CRASH_NOTICE, true);
    expect("card" in cardInput).toBe(true);
    expect(
      (cardInput as { card: { header: { template: string; title: { content: string } } } }).card
        .header,
    ).toMatchObject({
      template: "red",
      title: { content: "PIMO 异常退出" },
    });

    const markdownInput = buildFeishuNoticeInput(EXIT_CRASH_NOTICE, false);
    expect(markdownInput).toEqual({
      markdown: "**PIMO 异常退出**\n\n服务发生异常退出。\n退出原因：退出码 1",
    });
  });

  it("发送成功返回 delivered 回执并在 close() 释放传输层资源", async () => {
    const calls: Array<{ chatId: string; input: SendInput }> = [];
    let closed = false;

    const client = new FeishuNoticeClient(makeBot(), {
      send: async (chatId, input) => {
        calls.push({ chatId, input });
        return { messageId: "om_notice_1" };
      },
      close: async () => {
        closed = true;
      },
    });

    const receipt = await client.send(TARGET, EXIT_CRASH_NOTICE);
    await client.close();

    expect(receipt.status).toBe("delivered");
    if (receipt.status === "delivered") {
      expect(receipt.platformMessageId).toBe("om_notice_1");
    }
    expect(calls).toHaveLength(1);
    expect(calls[0]?.chatId).toBe("oc_dm_1");
    expect(closed).toBe(true);
  });

  it("按 LarkChannelError 区分 failed 与 unknown 回执", async () => {
    const deniedClient = new FeishuNoticeClient(makeBot(), {
      send: async () => {
        throw new LarkChannelError("permission_denied", "无发送权限");
      },
    });

    const deniedReceipt = await deniedClient.send(TARGET, EXIT_CRASH_NOTICE);
    expect(deniedReceipt.status).toBe("failed");

    const timeoutClient = new FeishuNoticeClient(makeBot(), {
      send: async () => {
        throw new LarkChannelError("send_timeout", "请求超时");
      },
    });

    const timeoutReceipt = await timeoutClient.send(TARGET, EXIT_CRASH_NOTICE);
    expect(timeoutReceipt.status).toBe("unknown");
  });

  it("拒绝不属于当前 Bot 或渠道的目标", async () => {
    const client = new FeishuNoticeClient(makeBot(), {
      send: async () => ({ messageId: "om_never" }),
    });

    await expect(client.send({ ...TARGET, botId: "other-bot" }, EXIT_CRASH_NOTICE)).rejects.toThrow(
      "投递目标与当前 Bot 不一致",
    );
  });
});
