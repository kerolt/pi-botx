import { describe, expect, it } from "vitest";
import {
  parseInteractionAnswer,
  parseInteractionRequest,
  parseInteractionResponse,
} from "../../src/core/contracts/interaction.ts";
import { target } from "../fixtures.ts";

const request = {
  kind: "interaction",
  requestId: "req_7d1",
  prompt: "选择要执行的检查",
  input: {
    kind: "select",
    options: [
      { id: "typecheck", label: "类型检查" },
      { id: "test", label: "测试", description: "运行全部单元测试" },
    ],
    multiple: true,
  },
  botId: "support-bot",
  target,
  createdAt: "2026-12-03T08:30:10Z",
};

describe("InteractionRequest", () => {
  it("接受选择型请求", () => {
    const parsed = parseInteractionRequest(request);
    expect(parsed.input.kind).toBe("select");
  });

  it("接受确认型与文本型输入", () => {
    expect(
      parseInteractionRequest({ ...request, input: { kind: "confirm", approveLabel: "重试" } })
        .input.kind,
    ).toBe("confirm");
    expect(
      parseInteractionRequest({
        ...request,
        input: { kind: "text", multiline: true, maxLength: 200 },
      }).input.kind,
    ).toBe("text");
  });

  it("拒绝空的选项列表", () => {
    expect(() =>
      parseInteractionRequest({ ...request, input: { kind: "select", options: [] } }),
    ).toThrow("InteractionRequest 校验失败");
  });

  it("拒绝未知的输入类型", () => {
    expect(() => parseInteractionRequest({ ...request, input: { kind: "rating" } })).toThrow(
      "InteractionRequest 校验失败",
    );
  });

  it("要求交互请求携带投递目标", () => {
    const { target: _target, ...withoutTarget } = request;
    expect(() => parseInteractionRequest(withoutTarget)).toThrow("InteractionRequest 校验失败");
  });
});

describe("InteractionResponse", () => {
  it("接受四种回答", () => {
    expect(parseInteractionResponse({ kind: "confirm", approved: true }).kind).toBe("confirm");
    expect(parseInteractionResponse({ kind: "select", optionIds: ["test"] }).kind).toBe("select");
    expect(parseInteractionResponse({ kind: "text", text: "跳过检查" }).kind).toBe("text");
    expect(parseInteractionResponse({ kind: "cancelled", reason: "用户离开" }).kind).toBe(
      "cancelled",
    );
  });

  it("拒绝空的选择结果", () => {
    expect(() => parseInteractionResponse({ kind: "select", optionIds: [] })).toThrow(
      "InteractionResponse 校验失败",
    );
  });

  it("拒绝空文本", () => {
    expect(() => parseInteractionResponse({ kind: "text", text: "" })).toThrow(
      "InteractionResponse 校验失败",
    );
  });
});

describe("InteractionAnswer", () => {
  it("记录回答者与回答时间", () => {
    const answer = {
      requestId: "req_7d1",
      answeredBy: { id: "ou_9f3c", name: "张三", isBot: false },
      response: { kind: "confirm", approved: true },
      answeredAt: "2026-12-03T08:30:30Z",
    };

    expect(parseInteractionAnswer(answer).answeredBy.id).toBe("ou_9f3c");
  });

  it("拒绝缺少回答者的记录", () => {
    expect(() =>
      parseInteractionAnswer({
        requestId: "req_7d1",
        response: { kind: "confirm", approved: true },
        answeredAt: "2026-12-03T08:30:30Z",
      }),
    ).toThrow("InteractionAnswer 校验失败");
  });
});
