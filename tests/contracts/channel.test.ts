import { describe, expect, it } from "vitest";
import {
  assertOutboundSupported,
  parseChannelCapabilities,
  parseChannelStatus,
} from "../../src/core/contracts/channel.ts";
import { capabilities, outboundMessage } from "../fixtures.ts";

describe("ChannelCapabilities", () => {
  it("接受完整的能力声明", () => {
    expect(parseChannelCapabilities(capabilities)).toEqual(capabilities);
  });

  it("允许省略文本长度上限", () => {
    const { maxTextLength: _maxTextLength, ...withoutLimit } = capabilities;
    expect(parseChannelCapabilities(withoutLimit).maxTextLength).toBeUndefined();
  });

  it("拒绝未知的交互类型", () => {
    expect(() => parseChannelCapabilities({ ...capabilities, interactions: ["rating"] })).toThrow(
      "ChannelCapabilities 校验失败",
    );
  });
});

describe("ChannelStatus", () => {
  it("接受已连接的渠道状态", () => {
    const status = {
      state: "connected",
      detail: "长连接已建立",
      updatedAt: "2026-12-03T08:30:00Z",
    };

    expect(parseChannelStatus(status)).toEqual(status);
  });

  it("允许省略详情", () => {
    const status = { state: "disconnected", updatedAt: "2026-12-03T08:30:00Z" };
    expect(parseChannelStatus(status).detail).toBeUndefined();
  });

  it("拒绝未知的连接状态", () => {
    expect(() =>
      parseChannelStatus({ state: "reconnecting", updatedAt: "2026-12-03T08:30:00Z" }),
    ).toThrow("ChannelStatus 校验失败");
  });

  it("拒绝缺少更新时间的状态", () => {
    expect(() => parseChannelStatus({ state: "failed" })).toThrow("ChannelStatus 校验失败");
  });
});

describe("assertOutboundSupported", () => {
  it("接受渠道支持的消息", () => {
    expect(() => assertOutboundSupported(outboundMessage, capabilities)).not.toThrow();
  });

  it("拒绝渠道不支持的 markdown", () => {
    expect(() =>
      assertOutboundSupported(outboundMessage, { ...capabilities, markdown: false }),
    ).toThrow("渠道不支持 markdown");
  });

  it("拒绝渠道不支持的话题线程", () => {
    expect(() =>
      assertOutboundSupported(outboundMessage, { ...capabilities, threads: false }),
    ).toThrow("渠道不支持话题线程");
  });

  it("拒绝渠道不支持的图片", () => {
    const message = {
      ...outboundMessage,
      blocks: [
        {
          kind: "image" as const,
          source: { kind: "url" as const, url: "https://example.com/a.png" },
        },
      ],
    };

    expect(() =>
      assertOutboundSupported(message, { ...capabilities, media: { image: false, file: true } }),
    ).toThrow("渠道不支持图片");
  });

  it("拒绝渠道不支持的文件", () => {
    const message = {
      ...outboundMessage,
      blocks: [
        {
          kind: "file" as const,
          source: { kind: "localPath" as const, path: "/tmp/build.log" },
          name: "build.log",
          mimeType: "text/plain",
        },
      ],
    };

    expect(() =>
      assertOutboundSupported(message, { ...capabilities, media: { image: true, file: false } }),
    ).toThrow("渠道不支持文件");
  });

  it("拒绝渠道不支持的卡片", () => {
    const message = {
      ...outboundMessage,
      blocks: [{ kind: "card" as const, title: "运行状态" }],
    };

    expect(() => assertOutboundSupported(message, { ...capabilities, cards: false })).toThrow(
      "渠道不支持卡片",
    );
  });

  it("拒绝渠道不支持的交互类型", () => {
    expect(() =>
      assertOutboundSupported(outboundMessage, { ...capabilities, interactions: ["select"] }),
    ).toThrow("渠道不支持 confirm 交互");
  });

  it("拒绝超过文本长度上限的内容", () => {
    expect(() =>
      assertOutboundSupported(outboundMessage, { ...capabilities, maxTextLength: 4 }),
    ).toThrow("超过渠道上限 4");
  });

  it("拒绝渠道不一致的消息", () => {
    expect(() =>
      assertOutboundSupported(outboundMessage, { ...capabilities, channel: "slack" }),
    ).toThrow("不一致");
  });

  it("一次报告全部不支持的块", () => {
    const message = {
      ...outboundMessage,
      blocks: [
        { kind: "text" as const, text: "**结果**", format: "markdown" as const },
        {
          kind: "image" as const,
          source: { kind: "url" as const, url: "https://example.com/a.png" },
        },
      ],
    };

    expect(() =>
      assertOutboundSupported(message, {
        ...capabilities,
        markdown: false,
        media: { image: false, file: false },
      }),
    ).toThrow("渠道不支持 markdown；渠道不支持图片");
  });
});
