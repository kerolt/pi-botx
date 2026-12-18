import { describe, expect, it } from "vitest";
import { buildOutboundSendSteps } from "../../src/channel/feishu/adapter.ts";
import type { DeliveryTarget, OutboundMessage } from "../../src/core/contracts/index.ts";

const target: DeliveryTarget = {
  botId: "support-bot",
  channel: "feishu",
  tenantOrDomain: "tenant_test",
  chatId: "oc_test",
};

describe("飞书出站转换", () => {
  it("转换 Markdown、图片与文件", () => {
    const message: OutboundMessage = {
      target,
      blocks: [
        { kind: "text", text: "**构建成功**", format: "markdown" },
        { kind: "image", source: { kind: "localPath", path: "/tmp/a.png" } },
        {
          kind: "file",
          source: { kind: "localPath", path: "/tmp/build.log" },
          name: "build.log",
        },
      ],
    };

    expect(buildOutboundSendSteps(message).map((step) => step.input)).toEqual([
      { markdown: "**构建成功**" },
      { image: { source: "/tmp/a.png" } },
      { file: { source: "/tmp/build.log", fileName: "build.log" } },
    ]);
  });

  it("纯文本使用 text 输入", () => {
    const steps = buildOutboundSendSteps({
      target,
      blocks: [{ kind: "text", text: "收到" }],
    });

    expect(steps.map((step) => step.input)).toEqual([{ text: "收到" }]);
  });

  it("只有第一块携带回复目标", () => {
    const steps = buildOutboundSendSteps({
      target,
      blocks: [
        { kind: "text", text: "第一段" },
        { kind: "text", text: "第二段" },
      ],
      replyToMessageId: "om_parent",
    });

    expect(steps[0]).toEqual({ input: { text: "第一段" }, replyTo: "om_parent" });
    expect(steps[1]).toEqual({ input: { text: "第二段" } });
  });

  it("没有回复目标时不附带 replyTo", () => {
    const steps = buildOutboundSendSteps({
      target,
      blocks: [{ kind: "text", text: "普通消息" }],
    });

    expect(steps[0]?.replyTo).toBeUndefined();
  });

  it("交互块转换为卡片", () => {
    const message: OutboundMessage = {
      target,
      blocks: [
        {
          kind: "interaction",
          requestId: "req_1",
          prompt: "确认",
          input: { kind: "confirm" },
        },
      ],
    };

    const steps = buildOutboundSendSteps(message);
    expect(steps[0]?.input).toMatchObject({
      card: {
        header: { title: { tag: "plain_text", content: "需要你回答" } },
      },
    });
  });

  it("命令卡片块转换为卡片输入", () => {
    const message: OutboundMessage = {
      target,
      blocks: [
        {
          kind: "card",
          title: "运行状态",
          tone: "warning",
          fields: [{ label: "状态", value: "空闲" }],
        },
      ],
    };

    const steps = buildOutboundSendSteps(message);
    expect(steps[0]?.input).toMatchObject({
      card: {
        header: {
          template: "orange",
          title: { tag: "plain_text", content: "运行状态" },
        },
      },
    });
  });

  it("带 Markdown 正文的卡片块使用 card 2.0", () => {
    const steps = buildOutboundSendSteps({
      target,
      blocks: [
        {
          kind: "card",
          title: "科技日报 12月10日",
          markdown: "### AI\n\n- 第一条",
        },
      ],
    });

    expect(steps[0]?.input).toEqual({
      card: {
        schema: "2.0",
        config: { wide_screen_mode: true },
        header: {
          template: "blue",
          title: { tag: "plain_text", content: "科技日报 12月10日" },
        },
        body: { elements: [{ tag: "markdown", content: "### AI\n\n- 第一条" }] },
      },
    });
  });

  it("拒绝渠道平台文件键", () => {
    const message: OutboundMessage = {
      target,
      blocks: [{ kind: "image", source: { kind: "platform", key: "img_key" } }],
    };

    expect(() => buildOutboundSendSteps(message)).toThrow("飞书出站媒体只支持本地路径或 URL");
  });
});
