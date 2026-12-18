import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ContractError } from "../../src/core/contracts/validation.ts";
import type { Gateway } from "../../src/core/gateway/gateway.ts";
import { inbound } from "./fixtures.ts";
import {
  ADMIN_ID,
  createGateway,
  createGatewayTestEnv,
  disposeGatewayTestEnv,
  type GatewayTestEnv,
  GROUP_ID,
  REVIEW_BOT_ID,
  readEvidence,
} from "./harness.ts";

let env: GatewayTestEnv;
let gateway: Gateway;

beforeEach(async () => {
  env = await createGatewayTestEnv();
  gateway = createGateway(env);
  gateway.start();
});

afterEach(async () => {
  await gateway.stop();
  await disposeGatewayTestEnv(env);
});

describe("入站接受与访问控制", () => {
  it("接受白名单私聊消息", () => {
    const result = gateway.accept(inbound({ eventId: "evt_accept" }));

    expect(result.accepted).toBe(true);
  });

  it("拒绝不存在的 Bot", () => {
    const result = gateway.accept(inbound({ botId: "missing-bot" }));

    expect(result).toEqual({
      accepted: false,
      reason: "unknown_bot",
      detail: "Bot 不存在：missing-bot",
    });
  });

  it("拒绝私聊陌生用户", () => {
    const result = gateway.accept(inbound({ senderId: "ou_stranger" }));

    expect(result).toMatchObject({ accepted: false, reason: "sender_not_allowed" });
  });

  it("拒绝群聊中未 @机器人的消息", () => {
    const result = gateway.accept(
      inbound({ chatType: "group", chatId: GROUP_ID, trigger: { kind: "direct" } }),
    );

    expect(result).toMatchObject({ accepted: false, reason: "mention_required" });
  });

  it("接受群聊中直接回复机器人的消息", () => {
    const result = gateway.accept(
      inbound({ chatType: "group", chatId: GROUP_ID, trigger: { kind: "reply" } }),
    );

    expect(result.accepted).toBe(true);
  });

  it("未授权命令被接受但只回复未授权，不调用模型", async () => {
    const result = gateway.accept(
      inbound({ eventId: "evt_unauthorized", trigger: { kind: "command", command: "/deploy" } }),
    );

    expect(result.accepted).toBe(true);
    await gateway.drain();

    if (!result.accepted) {
      throw new Error("消息未被接受");
    }

    expect(env.state.turns.find(result.turnId)?.state).toBe("succeeded");
    expect(await readEvidence(env)).toEqual([]);
  });

  it("重复事件返回未接受", () => {
    const message = inbound({ eventId: "evt_duplicate" });

    expect(gateway.accept(message).accepted).toBe(true);
    expect(gateway.accept(message)).toMatchObject({ accepted: false, reason: "duplicate" });
    expect(env.state.inboundEvents.has("support-bot", "evt_duplicate")).toBe(true);
  });

  it("不同 Bot 的相同事件分别去重", () => {
    const message = inbound({ eventId: "evt_shared" });
    const reviewMessage = inbound({ eventId: "evt_shared", botId: REVIEW_BOT_ID });

    expect(gateway.accept(message).accepted).toBe(true);
    expect(gateway.accept(reviewMessage).accepted).toBe(true);
  });

  it("非法入站消息直接抛出校验错误", () => {
    expect(() => gateway.accept({ eventId: "evt_invalid" })).toThrow(ContractError);
  });

  it("管理员可以提交未授权命令", () => {
    const result = gateway.accept(
      inbound({ senderId: ADMIN_ID, trigger: { kind: "command", command: "/deploy" } }),
    );

    expect(result.accepted).toBe(true);
  });
});

describe("入站图片与文件", () => {
  it("读取本地图片为 Base64 交给运行时", async () => {
    const imagePath = join(env.root, "screenshot.png");
    const content = Buffer.from("fake-png-bytes");
    await writeFile(imagePath, content);

    const result = gateway.accept(
      inbound({
        eventId: "evt_image",
        blocks: [
          { kind: "text", text: "请看截图" },
          { kind: "image", source: { kind: "localPath", path: imagePath }, mimeType: "image/png" },
        ],
      }),
    );

    expect(result.accepted).toBe(true);
    await gateway.drain();

    const evidence = await readEvidence(env);
    expect(evidence).toHaveLength(1);
    expect(evidence[0]?.text).toBe("请看截图");
    expect(evidence[0]?.images).toEqual([
      { type: "image", mimeType: "image/png", data: content.toString("base64") },
    ]);
  });

  it("文件以本地路径加入模型输入文本", async () => {
    const filePath = join(env.root, "build.log");
    await writeFile(filePath, "构建失败");

    const result = gateway.accept(
      inbound({
        eventId: "evt_file",
        blocks: [
          { kind: "text", text: "看下日志" },
          {
            kind: "file",
            source: { kind: "localPath", path: filePath },
            name: "build.log",
            mimeType: "text/plain",
          },
        ],
      }),
    );

    expect(result.accepted).toBe(true);
    await gateway.drain();

    const evidence = await readEvidence(env);
    expect(evidence[0]?.text).toContain("看下日志");
    expect(evidence[0]?.text).toContain(filePath);
    expect(evidence[0]?.images).toEqual([]);
  });
});
