import { describe, expect, it } from "vitest";
import { StreamCommandQueue } from "../../src/core/delivery/stream-queue.ts";

describe("StreamCommandQueue", () => {
  it("按顺序交付命令并在关闭后结束", async () => {
    const queue = new StreamCommandQueue();
    queue.push({ kind: "append", text: "第一段" });
    queue.push({ kind: "append", text: "第二段" });
    queue.push({ kind: "setContent", text: "完整内容" });
    queue.close();

    const commands = [];

    for await (const command of queue.drain()) {
      commands.push(command);
    }

    expect(commands).toEqual([
      { kind: "append", text: "第一段" },
      { kind: "append", text: "第二段" },
      { kind: "setContent", text: "完整内容" },
    ]);
  });

  it("等待中的消费者收到后续命令", async () => {
    const queue = new StreamCommandQueue();
    const iterator = queue.drain();
    const pending = iterator.next();

    queue.push({ kind: "append", text: "实时增量" });

    expect(await pending).toEqual({
      done: false,
      value: { kind: "append", text: "实时增量" },
    });

    queue.close();
    expect(await iterator.next()).toEqual({ done: true, value: undefined });
  });

  it("关闭时唤醒等待中的消费者", async () => {
    const queue = new StreamCommandQueue();
    const iterator = queue.drain();
    const pending = iterator.next();

    queue.close();

    expect(await pending).toEqual({ done: true, value: undefined });
  });

  it("关闭后拒绝新的命令", () => {
    const queue = new StreamCommandQueue();
    queue.close();

    expect(() => queue.push({ kind: "append", text: "迟到" })).toThrow("流式队列已关闭");
  });
});
