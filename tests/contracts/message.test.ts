import { describe, expect, it } from "vitest";
import { parseInboundMessage, parseOutboundMessage } from "../../src/core/contracts/message.ts";
import { inboundMessage, outboundMessage } from "../fixtures.ts";

describe("InboundMessage", () => {
  it("接受归一化后的入站消息", () => {
    expect(parseInboundMessage(inboundMessage)).toEqual(inboundMessage);
  });

  it("接受本地路径的图片与文件附件", () => {
    const message = {
      ...inboundMessage,
      blocks: [
        {
          kind: "image",
          source: { kind: "localPath", path: "/tmp/pi-im/attachments/screenshot.png" },
          mimeType: "image/png",
          alt: "构建日志截图",
        },
        {
          kind: "file",
          source: { kind: "localPath", path: "/tmp/pi-im/attachments/build.log" },
          name: "build.log",
          mimeType: "text/plain",
        },
      ],
    };

    expect(parseInboundMessage(message).blocks).toHaveLength(2);
  });

  it("拒绝非本地路径的入站图片", () => {
    for (const source of [
      { kind: "platform", key: "img_v2_9f" },
      { kind: "url", url: "https://example.com/a.png" },
    ]) {
      expect(() =>
        parseInboundMessage({
          ...inboundMessage,
          blocks: [{ kind: "image", source, mimeType: "image/png" }],
        }),
      ).toThrow("InboundMessage 校验失败");
    }
  });

  it("入站图片必须提供 mimeType", () => {
    expect(() =>
      parseInboundMessage({
        ...inboundMessage,
        blocks: [{ kind: "image", source: { kind: "localPath", path: "/tmp/pi-im/a.png" } }],
      }),
    ).toThrow("InboundMessage 校验失败");
  });

  it("拒绝空的内容块", () => {
    expect(() => parseInboundMessage({ ...inboundMessage, blocks: [] })).toThrow(
      "InboundMessage 校验失败",
    );
  });

  it("拒绝非 UTC 时间戳", () => {
    expect(() =>
      parseInboundMessage({ ...inboundMessage, receivedAt: "2026-12-03 08:30:00" }),
    ).toThrow("InboundMessage 校验失败");
  });

  it("拒绝未知的触发原因", () => {
    expect(() => parseInboundMessage({ ...inboundMessage, trigger: { kind: "ambient" } })).toThrow(
      "InboundMessage 校验失败",
    );
  });

  it("拒绝没有事件标识的消息", () => {
    const { eventId: _eventId, ...withoutEventId } = inboundMessage;
    expect(() => parseInboundMessage(withoutEventId)).toThrow("InboundMessage 校验失败");
  });

  it("拒绝渠道私有字段", () => {
    expect(() => parseInboundMessage({ ...inboundMessage, chatId: "oc_other" })).toThrow(
      "InboundMessage 校验失败",
    );
  });
});

describe("InboundTrigger", () => {
  it("接受直接、@ 与回复触发的消息", () => {
    for (const kind of ["direct", "mention", "reply"] as const) {
      expect(parseInboundMessage({ ...inboundMessage, trigger: { kind } }).trigger).toEqual({
        kind,
      });
    }
  });

  it("命令触发必须携带命令名", () => {
    const trigger = { kind: "command", command: "/status" };
    expect(parseInboundMessage({ ...inboundMessage, trigger }).trigger).toEqual(trigger);
  });

  it("拒绝缺少命令名的命令触发", () => {
    expect(() => parseInboundMessage({ ...inboundMessage, trigger: { kind: "command" } })).toThrow(
      "InboundMessage 校验失败",
    );
  });

  it("拒绝直接、@ 与回复触发携带命令名", () => {
    for (const kind of ["direct", "mention", "reply"] as const) {
      expect(() =>
        parseInboundMessage({ ...inboundMessage, trigger: { kind, command: "/status" } }),
      ).toThrow("InboundMessage 校验失败");
    }
  });

  it("拒绝不以斜杠开头的命令名", () => {
    expect(() =>
      parseInboundMessage({ ...inboundMessage, trigger: { kind: "command", command: "status" } }),
    ).toThrow("InboundMessage 校验失败");
  });
});

describe("OutboundMessage", () => {
  it("接受内容块与交互块的组合", () => {
    expect(parseOutboundMessage(outboundMessage)).toEqual(outboundMessage);
  });

  it("拒绝没有投递目标的消息", () => {
    expect(() => parseOutboundMessage({ blocks: outboundMessage.blocks })).toThrow(
      "OutboundMessage 校验失败",
    );
  });

  it("拒绝空的内容块", () => {
    expect(() => parseOutboundMessage({ ...outboundMessage, blocks: [] })).toThrow(
      "OutboundMessage 校验失败",
    );
  });

  it("接受 https 资源地址", () => {
    const message = {
      ...outboundMessage,
      blocks: [
        {
          kind: "file",
          source: { kind: "url", url: "https://example.com/build.log" },
          name: "build.log",
        },
      ],
    };

    expect(parseOutboundMessage(message).blocks).toHaveLength(1);
  });

  it("拒绝 http 资源地址", () => {
    expect(() =>
      parseOutboundMessage({
        ...outboundMessage,
        blocks: [
          {
            kind: "image",
            source: { kind: "url", url: "http://example.com/panel.png" },
          },
        ],
      }),
    ).toThrow("OutboundMessage 校验失败");
  });

  it("拒绝本地文件协议", () => {
    expect(() =>
      parseOutboundMessage({
        ...outboundMessage,
        blocks: [
          {
            kind: "file",
            source: { kind: "url", url: "file:///tmp/build.log" },
            name: "build.log",
          },
        ],
      }),
    ).toThrow("OutboundMessage 校验失败");
  });
});
