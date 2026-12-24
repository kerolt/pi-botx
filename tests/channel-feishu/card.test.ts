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

function markdownOf(card: InteractionCard): string {
  return card.body.elements
    .filter((element) => element.tag === "markdown")
    .map((element) => (element.tag === "markdown" ? element.content : ""))
    .join("\n");
}

function formOf(card: InteractionCard) {
  const form = card.body.elements.find((element) => element.tag === "form");

  return form?.tag === "form" ? form : undefined;
}

function confirmButtonsOf(card: InteractionCard) {
  const set = card.body.elements.find((element) => element.tag === "column_set");

  return set?.tag === "column_set" ? set.columns.flatMap((column) => column.elements) : [];
}

describe("卡片构造", () => {
  it("confirm 用 card 2.0 回调按钮，文案可自定义并带请求 ID", () => {
    const card = buildInteractionCard({
      ...request,
      input: { kind: "confirm", approveLabel: "继续", rejectLabel: "取消" },
    });
    const buttons = confirmButtonsOf(card);

    expect(card.schema).toBe("2.0");
    expect(card.config.update_multi).toBe(true);
    expect(card.header.template).toBe("blue");
    expect(card.header.title.content).toBe("需要你回答");
    expect(markdownOf(card)).toContain("是否继续部署？");
    expect(buttons.map((button) => button.text.content)).toEqual(["继续", "取消"]);
    expect(buttons[0]?.behaviors).toEqual([
      {
        type: "callback",
        value: {
          piImRequestId: "req_1",
          piImResponse: { kind: "confirm", approved: true },
        },
      },
    ]);
    expect(buttons[1]?.behaviors).toEqual([
      {
        type: "callback",
        value: {
          piImRequestId: "req_1",
          piImResponse: { kind: "confirm", approved: false },
        },
      },
    ]);
  });

  it("confirm 缺省文案为“是”与“否”", () => {
    const buttons = confirmButtonsOf(buildInteractionCard(request));

    expect(buttons.map((button) => button.text.content)).toEqual(["是", "否"]);
  });

  it("单选 select 用表单单选组件和提交按钮", () => {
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
    const form = formOf(card);
    const select = form?.elements[0];

    expect(markdownOf(card)).toBe("是否继续部署？");
    expect(confirmButtonsOf(card)).toEqual([]);
    expect(select).toEqual({
      tag: "select_static",
      name: "option",
      required: true,
      placeholder: { tag: "plain_text", content: "请选择" },
      options: [
        { text: { tag: "plain_text", content: "开发环境" }, value: "option-1" },
        { text: { tag: "plain_text", content: "生产环境" }, value: "option-2" },
      ],
      width: "fill",
    });
    expect(form?.elements[1]).toEqual({
      tag: "button",
      name: "piInteractionSubmit",
      text: { tag: "plain_text", content: "提交" },
      type: "primary",
      form_action_type: "submit",
      behaviors: [{ type: "callback", value: { piImRequestId: "req_1" } }],
    });
  });

  it("多选用表单多选组件，文本用输入框", () => {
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

    expect(formOf(multi)?.elements[0]).toMatchObject({
      tag: "multi_select_static",
      name: "option",
      required: true,
      width: "fill",
    });
    expect(formOf(text)?.elements[0]).toEqual({
      tag: "input",
      name: "text",
      required: true,
      placeholder: { tag: "plain_text", content: "例如 demo" },
      max_length: 1000,
      width: "fill",
    });
    expect(markdownOf(multi)).toBe("是否继续部署？");
    expect(markdownOf(text)).toBe("是否继续部署？");
  });

  it("文本多行输入使用多行输入框", () => {
    const card = buildInteractionCard({
      ...request,
      input: { kind: "text", multiline: true },
    });

    expect(formOf(card)?.elements[0]).toMatchObject({
      tag: "input",
      placeholder: { tag: "plain_text", content: "请输入" },
      input_type: "multiline_text",
      auto_resize: true,
    });
  });

  it("带过期时间时用本地时间展示说明行", () => {
    const card = buildInteractionCard({ ...request, expiresAt: "2026-12-03T08:40:00.000Z" });
    const note = card.body.elements.find(
      (element) => element.tag === "markdown" && element.text_size === "notation",
    );

    expect(note).toEqual({
      tag: "markdown",
      content:
        "有效期至 <local_datetime millisecond='1796287200000' format_type='date_num'></local_datetime> <local_datetime millisecond='1796287200000' format_type='time'></local_datetime>",
      text_size: "notation",
    });
  });

  it("回答结果卡片保留提问正文并显示摘要或拒绝原因，不再带交互组件", () => {
    const answered = buildInteractionResultCard({
      kind: "answered",
      requestId: "req_1",
      prompt: "是否继续部署？",
      summary: "已记录：是",
    });
    const rejected = buildInteractionResultCard({
      kind: "rejected",
      prompt: "是否继续部署？",
      reason: "只有管理员可以回答",
    });

    expect(answered.schema).toBe("2.0");
    expect(answered.header.template).toBe("green");
    expect(answered.header.title.content).toBe("已记录回答");
    expect(answered.body.elements).toEqual([
      { tag: "markdown", content: "是否继续部署？" },
      { tag: "hr" },
      { tag: "markdown", content: "已记录：是" },
    ]);
    expect(formOf(answered)).toBeUndefined();
    expect(confirmButtonsOf(answered)).toEqual([]);
    expect(rejected.header.template).toBe("orange");
    expect(rejected.header.title.content).toBe("回答未被接受");
    expect(rejected.body.elements).toEqual([
      { tag: "markdown", content: "是否继续部署？" },
      { tag: "hr" },
      { tag: "markdown", content: "只有管理员可以回答" },
    ]);
  });

  it("回调响应把卡片包在 card.type=raw 里", () => {
    const result = buildInteractionResultCard({
      kind: "answered",
      requestId: "req_1",
      prompt: "是否继续部署？",
      summary: "已记录：是",
    });

    expect(cardCallbackResponse(result)).toEqual({
      card: { type: "raw", data: result },
    });
  });
});

describe("卡片回调转换", () => {
  function normalize(value: unknown, formValue?: Record<string, unknown>): CardActionEvent {
    const raw = {
      context: { open_message_id: "om_card", open_chat_id: "oc_test" },
      operator: { open_id: "ou_operator" },
      action: {
        value,
        tag: "button",
        ...(formValue === undefined ? {} : { form_value: formValue }),
      },
    };
    const normalized = normalizeCardAction(raw, { includeRaw: true });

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

  it("表单单选转换为选项回答", () => {
    const event = normalize({ piImRequestId: "req_1" }, { option: "option-2" });

    expect(convertCardAction(event, now)?.response).toEqual({
      kind: "select",
      optionIds: ["option-2"],
    });
  });

  it("表单多选转换为多个选项回答", () => {
    const event = normalize({ piImRequestId: "req_1" }, { option: ["option-1", "option-2"] });

    expect(convertCardAction(event, now)?.response).toEqual({
      kind: "select",
      optionIds: ["option-1", "option-2"],
    });
  });

  it("表单输入转换为文本回答", () => {
    const event = normalize({ piImRequestId: "req_1" }, { text: "回复内容" });

    expect(convertCardAction(event, now)?.response).toEqual({ kind: "text", text: "回复内容" });
  });

  it("空白文本与缺少表单值被忽略", () => {
    expect(
      convertCardAction(normalize({ piImRequestId: "req_1" }, { text: "  " }), now),
    ).toBeUndefined();
    expect(convertCardAction(normalize({ piImRequestId: "req_1" }), now)).toBeUndefined();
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
        text: "请回答",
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
        text: "需要你回答：是否继续部署？",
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
      text: "需要你回答：是否继续部署？",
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
