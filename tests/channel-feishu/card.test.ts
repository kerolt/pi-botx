import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type CardActionEvent, normalizeCardAction } from "@larksuiteoapi/node-sdk";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { convertCardAction, FeishuChannelAdapter } from "../../src/channel/feishu/adapter.ts";
import {
  buildContentCard,
  buildInteractionCard,
  buildInteractionResultCard,
  cardCallbackResponse,
  type InteractionCard,
} from "../../src/channel/feishu/card.ts";
import type {
  CardBlock,
  InteractionRequest,
  OutboundBlock,
} from "../../src/core/contracts/index.ts";
import { interactionDeliveryOf } from "../../src/core/delivery/interaction.ts";
import type { Bot } from "../../src/core/domain/bot.ts";
import { botFor } from "../gateway/harness.ts";

const request: InteractionRequest = {
  kind: "interaction",
  requestId: "req_1",
  prompt: "是否继续部署？",
  input: { kind: "confirm" },
  botId: "support-bot",
  target: {
    botId: "support-bot",
    channel: "feishu",
    tenantOrDomain: "tenant_test",
    chatId: "oc_test",
  },
  createdAt: "2026-12-03T08:30:00.000Z",
};

const now = () => new Date("2026-12-03T08:35:00.000Z");

function buttonsOf(card: InteractionCard) {
  return card.elements.flatMap((element) => (element.tag === "action" ? element.actions : []));
}

function textOf(card: InteractionCard): string {
  return card.elements
    .filter((element) => element.tag === "div")
    .map((element) => (element.tag === "div" ? element.text.content : ""))
    .join("\n");
}

describe("卡片构造", () => {
  it("confirm 渲染两个按钮，文案可自定义并带请求 ID", () => {
    const card = buildInteractionCard({
      ...request,
      input: { kind: "confirm", approveLabel: "继续", rejectLabel: "取消" },
    });
    const buttons = buttonsOf(card);

    expect(card.config.update_multi).toBe(true);
    expect(card.header.title.content).toBe("需要你回答");
    expect(textOf(card)).toContain("是否继续部署？");
    expect(buttons.map((button) => button.text.content)).toEqual(["继续", "取消"]);
    expect(buttons[0]?.value).toEqual({
      piImRequestId: "req_1",
      piImResponse: { kind: "confirm", approved: true },
    });
    expect(buttons[1]?.value).toEqual({
      piImRequestId: "req_1",
      piImResponse: { kind: "confirm", approved: false },
    });
  });

  it("confirm 缺省文案为“是”与“否”", () => {
    const buttons = buttonsOf(buildInteractionCard(request));

    expect(buttons.map((button) => button.text.content)).toEqual(["是", "否"]);
  });

  it("单选 select 每个选项一个按钮，正文不重复列表", () => {
    const card = buildInteractionCard({
      ...request,
      input: {
        kind: "select",
        options: [
          { id: "option-1", label: "开发环境", description: "本地调试" },
          { id: "option-2", label: "生产环境" },
        ],
      },
    });
    const buttons = buttonsOf(card);

    expect(textOf(card)).toBe("是否继续部署？");
    expect(buttons.map((button) => button.text.content)).toEqual(["开发环境", "生产环境"]);
    expect(buttons[1]?.value).toEqual({
      piImRequestId: "req_1",
      piImResponse: { kind: "select", optionIds: ["option-2"] },
    });
  });

  it("多选与文本不使用按钮，只给说明", () => {
    const multi = buildInteractionCard({
      ...request,
      input: {
        kind: "select",
        multiple: true,
        options: [
          { id: "option-1", label: "开发环境" },
          { id: "option-2", label: "生产环境" },
        ],
      },
    });
    const text = buildInteractionCard({
      ...request,
      input: { kind: "text", placeholder: "例如 demo", maxLength: 4096 },
    });

    expect(buttonsOf(multi)).toEqual([]);
    expect(buttonsOf(text)).toEqual([]);
    expect(textOf(multi)).toContain("1. 开发环境");
    expect(textOf(multi)).toContain("请回复选项序号或 ID，多个用逗号分隔。");
    expect(textOf(text)).toContain("请直接回复文字内容（例如 demo），最多 4096 字。");
  });

  it("带过期时间时追加说明行", () => {
    const card = buildInteractionCard({ ...request, expiresAt: "2026-12-03T08:40:00.000Z" });
    const note = card.elements.find((element) => element.tag === "note");

    expect(note).toEqual({
      tag: "note",
      elements: [{ tag: "plain_text", content: "有效期至 2026-12-03T08:40:00.000Z" }],
    });
  });

  it("回答结果卡片显示摘要或拒绝原因，且不再带按钮", () => {
    const answered = buildInteractionResultCard({
      kind: "answered",
      requestId: "req_1",
      summary: "已记录：是",
    });
    const rejected = buildInteractionResultCard({ kind: "rejected", reason: "只有管理员可以回答" });

    expect(answered.header.title.content).toBe("已记录回答");
    expect(textOf(answered)).toBe("已记录：是");
    expect(buttonsOf(answered)).toEqual([]);
    expect(rejected.header.title.content).toBe("回答未被接受");
    expect(textOf(rejected)).toBe("只有管理员可以回答");
  });

  it("回调响应把卡片包在 card.type=raw 里", () => {
    const result = buildInteractionResultCard({
      kind: "answered",
      requestId: "req_1",
      summary: "已记录：是",
    });

    expect(cardCallbackResponse(result)).toEqual({
      card: { type: "raw", data: result },
    });
  });
});

describe("卡片回调转换", () => {
  function normalize(value: unknown): CardActionEvent {
    const normalized = normalizeCardAction({
      context: { open_message_id: "om_card", open_chat_id: "oc_test" },
      operator: { open_id: "ou_operator" },
      action: { value, tag: "button" },
    });

    if (normalized === null) {
      throw new Error("卡片事件标准化失败");
    }

    return normalized;
  }

  it("confirm 按钮转换为带操作者的回答", () => {
    const event = normalize({
      piImRequestId: "req_1",
      piImResponse: { kind: "confirm", approved: true },
    });
    const answer = convertCardAction(event, now);

    expect(answer).toEqual({
      requestId: "req_1",
      answeredBy: { id: "ou_operator", isBot: false },
      response: { kind: "confirm", approved: true },
      answeredAt: "2026-12-03T08:35:00.000Z",
    });
    expect(event.messageId).toBe("om_card");
  });

  it("select 按钮转换为选项回答", () => {
    const event = normalize({
      piImRequestId: "req_1",
      piImResponse: { kind: "select", optionIds: ["option-2"] },
    });

    expect(convertCardAction(event, now)?.response).toEqual({
      kind: "select",
      optionIds: ["option-2"],
    });
  });

  it("非本应用的按钮值被忽略", () => {
    expect(convertCardAction(normalize({ action: "other" }), now)).toBeUndefined();
    expect(
      convertCardAction(
        normalize({ piImRequestId: "req_1", piImResponse: { kind: "unknown" } }),
        now,
      ),
    ).toBeUndefined();
  });
});

describe("渠道能力与投递判断", () => {
  let root: string;
  let bot: Bot;
  let adapter: FeishuChannelAdapter;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "pi-im-feishu-card-"));
    bot = botFor(join(root, "workspace"), "support-bot", "feishu-support");
    adapter = new FeishuChannelAdapter(
      bot,
      { appId: "test-app", appSecret: "test-secret" },
      { mediaDir: join(root, "media") },
    );
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it("飞书声明支持三种交互，投递层据此发卡片", () => {
    expect(adapter.capabilities.interactions).toEqual(["confirm", "select", "text"]);

    for (const input of [
      { kind: "confirm" as const },
      { kind: "select" as const, options: [{ id: "option-1", label: "开发环境" }] },
      { kind: "text" as const },
    ]) {
      const delivery = interactionDeliveryOf({
        request: { ...request, input },
        target: request.target,
        capabilities: adapter.capabilities,
        fallbackText: "请回答",
      });

      expect(delivery.kind).toBe("card");

      if (delivery.kind === "card") {
        const block = delivery.message.blocks[0] as OutboundBlock;
        expect(block.kind).toBe("interaction");
      }
    }
  });

  it("Bot 关闭卡片后按纯文本投递", () => {
    const plain = new FeishuChannelAdapter(
      { ...bot, cards: false },
      { appId: "test-app", appSecret: "test-secret" },
      { mediaDir: join(root, "media") },
    );

    expect(plain.capabilities.cards).toBe(false);
    expect(plain.capabilities.streaming).toBe(false);
    expect(
      interactionDeliveryOf({
        request,
        target: request.target,
        capabilities: plain.capabilities,
        fallbackText: "需要你回答：是否继续部署？",
      }),
    ).toEqual({ kind: "text", text: "需要你回答：是否继续部署？" });
  });

  it("渠道不支持时只发纯文本，不发卡片", () => {
    const delivery = interactionDeliveryOf({
      request,
      target: request.target,
      capabilities: {
        channel: "feishu",
        threads: true,
        streaming: true,
        markdown: true,
        cards: true,
        media: { image: true, file: true },
        interactions: [],
      },
      fallbackText: "需要你回答：是否继续部署？",
    });

    expect(delivery).toEqual({ kind: "text", text: "需要你回答：是否继续部署？" });
  });
});

describe("命令回复卡片", () => {
  it("转换标题配色、字段、段落与底部说明", () => {
    const block: CardBlock = {
      kind: "card",
      title: "运行状态",
      tone: "success",
      fields: [
        { label: "人格", value: "default" },
        { label: "工作区", value: "/home/kerolt/projects/pi/pi-im" },
      ],
      sections: [{ title: "可用模型", markdown: "alpha，beta" }],
      footer: "发送 /help 查看全部命令",
    };

    expect(buildContentCard(block)).toEqual({
      config: { wide_screen_mode: true, update_multi: true },
      header: {
        template: "green",
        title: { tag: "plain_text", content: "运行状态" },
      },
      elements: [
        {
          tag: "div",
          fields: [
            { is_short: true, text: { tag: "lark_md", content: "**人格**\ndefault" } },
            {
              is_short: false,
              text: { tag: "lark_md", content: "**工作区**\n/home/kerolt/projects/pi/pi-im" },
            },
          ],
        },
        { tag: "div", text: { tag: "lark_md", content: "**可用模型**\nalpha，beta" } },
        { tag: "hr" },
        { tag: "note", elements: [{ tag: "plain_text", content: "发送 /help 查看全部命令" }] },
      ],
    });
  });

  it("未指定配色时使用普通信息配色", () => {
    const card = buildContentCard({ kind: "card", title: "会话历史" });

    expect(card.header.template).toBe("blue");
    expect(card.elements).toEqual([]);
  });

  it("对齐列表每行渲染为固定权重的两列", () => {
    const card = buildContentCard({
      kind: "card",
      title: "可用命令",
      entries: {
        rows: [
          { label: "/help", value: "查看命令列表" },
          { label: "/preset [id]", value: "查看或切换默认人格（仅管理员）" },
        ],
      },
    });

    expect(card.elements).toEqual([
      {
        tag: "column_set",
        flex_mode: "none",
        horizontal_spacing: "default",
        columns: [
          {
            tag: "column",
            width: "weighted",
            weight: 3,
            vertical_align: "top",
            elements: [{ tag: "div", text: { tag: "lark_md", content: "**/help**" } }],
          },
          {
            tag: "column",
            width: "weighted",
            weight: 5,
            vertical_align: "top",
            elements: [{ tag: "div", text: { tag: "lark_md", content: "查看命令列表" } }],
          },
        ],
      },
      {
        tag: "column_set",
        flex_mode: "none",
        horizontal_spacing: "default",
        columns: [
          {
            tag: "column",
            width: "weighted",
            weight: 3,
            vertical_align: "top",
            elements: [{ tag: "div", text: { tag: "lark_md", content: "**/preset [id]**" } }],
          },
          {
            tag: "column",
            width: "weighted",
            weight: 5,
            vertical_align: "top",
            elements: [
              {
                tag: "div",
                text: { tag: "lark_md", content: "查看或切换默认人格（仅管理员）" },
              },
            ],
          },
        ],
      },
    ]);
  });
});
