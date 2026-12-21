import { describe, expect, it } from "vitest";
import type { ChannelCapabilities } from "../../src/core/contracts/channel.ts";
import type { StructuredReply } from "../../src/core/contracts/reply.ts";
import {
  finalReplyOf,
  renderCardBlock,
  renderReplyBlock,
  renderTextBlock,
} from "../../src/core/delivery/reply-render.ts";

const reply: StructuredReply = {
  title: "运行状态",
  tone: "success",
  fields: [{ label: "状态", value: "空闲" }],
  entries: { title: "条目", rows: [{ label: "/help", value: "查看命令" }] },
  sections: [{ title: "说明", markdown: "正文内容" }],
  footer: "底部说明",
};

const capabilities: ChannelCapabilities = {
  channel: "feishu",
  threads: true,
  streaming: true,
  markdown: true,
  cards: true,
  media: { image: true, file: true },
  interactions: ["confirm", "select", "text"],
};

describe("reply-render", () => {
  it("renderTextBlock 在 markdown 为真时生成 markdown 格式文本", () => {
    expect(renderTextBlock(reply, true)).toEqual({
      kind: "text",
      text: "运行状态\n状态：空闲\n/help  查看命令\n【说明】\n正文内容\n底部说明",
      format: "markdown",
    });
  });

  it("renderTextBlock 在 markdown 为假时生成 plain 格式文本", () => {
    expect(renderTextBlock(reply, false).format).toBe("plain");
  });

  it("renderCardBlock 生成与回复字段一致的卡片块", () => {
    expect(renderCardBlock(reply)).toEqual({ kind: "card", ...reply });
  });

  it("renderReplyBlock 按 cards 能力选择同层输出类型", () => {
    expect(renderReplyBlock(reply, capabilities)).toEqual({ kind: "card", ...reply });
    expect(renderReplyBlock(reply, { ...capabilities, cards: false })).toEqual(
      renderTextBlock(reply, true),
    );
  });

  it("finalReplyOf 在成功时保持原回复", () => {
    expect(finalReplyOf(reply, "succeeded")).toBe(reply);
  });

  it("finalReplyOf 在失败与取消时写入错误配色与底部说明", () => {
    expect(finalReplyOf(reply, "failed", "上游超时")).toMatchObject({
      tone: "error",
      footer: "上游超时",
    });
    expect(finalReplyOf(reply, "cancelled")).toMatchObject({
      tone: "error",
      footer: "已取消执行。",
    });
  });
});
