import type { AgentSessionEvent } from "@earendil-works/pi-coding-agent";
import { describe, expect, it } from "vitest";
import { translateSessionEvent } from "../../src/core/runtime/events.js";

type MessageUpdateEvent = Extract<AgentSessionEvent, { type: "message_update" }>;
type MessageEndEvent = Extract<AgentSessionEvent, { type: "message_end" }>;
type AssistantMessage = Extract<
  MessageUpdateEvent["assistantMessageEvent"],
  { type: "text_delta" }
>["partial"];

function assistantMessage(overrides: Partial<AssistantMessage> = {}): AssistantMessage {
  return {
    role: "assistant",
    content: [],
    api: "anthropic-messages",
    provider: "anthropic",
    model: "claude-sonnet-4-5",
    timestamp: 0,
    usage: {
      input: 1,
      output: 1,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 2,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "stop",
    ...overrides,
  };
}

describe("translateSessionEvent", () => {
  it("转换文本增量与推理增量", () => {
    const message = assistantMessage();

    expect(
      translateSessionEvent({
        type: "message_update",
        message,
        assistantMessageEvent: {
          type: "text_delta",
          contentIndex: 0,
          delta: "你好",
          partial: message,
        },
      } satisfies MessageUpdateEvent),
    ).toEqual({ type: "text_delta", delta: "你好" });

    expect(
      translateSessionEvent({
        type: "message_update",
        message,
        assistantMessageEvent: {
          type: "thinking_delta",
          contentIndex: 0,
          delta: "先分析问题",
          partial: message,
        },
      } satisfies MessageUpdateEvent),
    ).toEqual({ type: "reasoning_delta", delta: "先分析问题" });
  });

  it("转换模型错误", () => {
    const error = assistantMessage({ stopReason: "error", errorMessage: "请求被拒绝" });
    const event: MessageUpdateEvent = {
      type: "message_update",
      message: error,
      assistantMessageEvent: { type: "error", reason: "error", error },
    };

    expect(translateSessionEvent(event)).toEqual({
      type: "error",
      message: "上游调用失败：请求被拒绝",
    });
  });

  it("模型错误缺少说明时只回固定说明", () => {
    const error = assistantMessage({ stopReason: "error" });
    const event: MessageUpdateEvent = {
      type: "message_update",
      message: error,
      assistantMessageEvent: { type: "error", reason: "error", error },
    };

    expect(translateSessionEvent(event)).toEqual({ type: "error", message: "上游调用失败" });
  });

  it("message_end 携带错误收尾时上报上游失败", () => {
    const event: MessageEndEvent = {
      type: "message_end",
      message: assistantMessage({
        stopReason: "error",
        errorMessage: 'OpenCode Go: Post "https://api": ECONNRESET',
      }),
    };

    expect(translateSessionEvent(event)).toEqual({
      type: "error",
      message: '上游调用失败：OpenCode Go: Post "https://api": ECONNRESET',
    });
  });

  it("message_end 错误缺少说明时只回固定说明", () => {
    const event: MessageEndEvent = {
      type: "message_end",
      message: assistantMessage({ stopReason: "error" }),
    };

    expect(translateSessionEvent(event)).toEqual({ type: "error", message: "上游调用失败" });
  });

  it("message_end 正常结束或非助手消息不产生错误事件", () => {
    expect(
      translateSessionEvent({
        type: "message_end",
        message: assistantMessage({ stopReason: "stop" }),
      }),
    ).toBeUndefined();

    expect(
      translateSessionEvent({
        type: "message_end",
        message: { role: "user", content: "你好", timestamp: 0 },
      }),
    ).toBeUndefined();
  });

  it("转换工具开始、更新与结束", () => {
    expect(
      translateSessionEvent({
        type: "tool_execution_start",
        toolCallId: "call_1",
        toolName: "read",
        args: { path: "a.txt" },
      }),
    ).toEqual({
      type: "tool_start",
      toolCallId: "call_1",
      toolName: "read",
      args: { path: "a.txt" },
    });

    expect(
      translateSessionEvent({
        type: "tool_execution_update",
        toolCallId: "call_1",
        toolName: "read",
        args: { path: "a.txt" },
        partialResult: { content: [] },
      }),
    ).toEqual({
      type: "tool_update",
      toolCallId: "call_1",
      toolName: "read",
      partialResult: { content: [] },
    });

    expect(
      translateSessionEvent({
        type: "tool_execution_end",
        toolCallId: "call_1",
        toolName: "read",
        result: {},
        isError: false,
        durationMs: 12,
      }),
    ).toEqual({
      type: "tool_end",
      toolCallId: "call_1",
      toolName: "read",
      isError: false,
      durationMs: 12,
    });
  });

  it("转换落定事件", () => {
    expect(translateSessionEvent({ type: "agent_settled", aborted: false })).toEqual({
      type: "settled",
      aborted: false,
    });
  });

  it("忽略无关事件", () => {
    expect(translateSessionEvent({ type: "turn_start" })).toBeUndefined();
  });
});
