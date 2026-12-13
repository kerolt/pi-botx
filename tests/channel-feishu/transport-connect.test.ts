import type { LarkChannel } from "@larksuiteoapi/node-sdk";
import { describe, expect, it } from "vitest";
import { wrapLarkChannel } from "../../src/channel/feishu/transport.js";

interface CloseCall {
  force?: boolean;
}

/** 只实现连接与关闭两条路径的假 channel。 */
function fakeChannel(connectError?: Error): {
  channel: LarkChannel;
  closeCalls: CloseCall[];
} {
  const closeCalls: CloseCall[] = [];

  const channel = {
    rawWsClient: {
      close: (options?: CloseCall) => {
        closeCalls.push(options ?? {});
      },
    },
    connect: async () => {
      if (connectError !== undefined) {
        throw connectError;
      }
    },
  } as unknown as LarkChannel;

  return { channel, closeCalls };
}

describe("飞书传输连接清理", () => {
  it("连接失败时强制关闭 SDK 创建的实例", async () => {
    const { channel, closeCalls } = fakeChannel(new Error("WebSocket handshake did not complete"));
    const transport = wrapLarkChannel(channel);

    await expect(transport.connect()).rejects.toThrow("WebSocket handshake did not complete");
    expect(closeCalls).toEqual([{ force: true }]);
  });

  it("连接成功时不关闭实例", async () => {
    const { channel, closeCalls } = fakeChannel();
    const transport = wrapLarkChannel(channel);

    await expect(transport.connect()).resolves.toBeUndefined();
    expect(closeCalls).toEqual([]);
  });

  it("失败路径上没有实例时安静返回", async () => {
    const channel = {
      connect: async () => {
        throw new Error("凭据无效");
      },
    } as unknown as LarkChannel;

    await expect(wrapLarkChannel(channel).connect()).rejects.toThrow("凭据无效");
  });
});
