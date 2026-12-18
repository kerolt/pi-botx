import { describe, expect, it } from "vitest";
import { errorDetailOf } from "../../src/channel/feishu/adapter.ts";
import {
  FeishuTransportError,
  toFeishuTransportError,
  withTransportError,
} from "../../src/channel/feishu/errors.ts";
import type { DeliveryTarget } from "../../src/core/contracts/index.ts";

const APP_ID = "cli_fake_app_id_123";
const APP_SECRET = "fake_app_secret_value_456";

/** 与 axios 客户端错误同形状：请求配置里带着凭据。 */
function axiosLikeError(): Error {
  return Object.assign(new Error(`Request failed with status code 400`), {
    code: "ERR_BAD_REQUEST",
    config: {
      method: "post",
      url: "/open-apis/auth/v3/tenant_access_token/internal",
      data: JSON.stringify({ app_id: APP_ID, app_secret: APP_SECRET }),
      headers: { authorization: `Bearer ${APP_SECRET}` },
    },
    request: { authorization: `Bearer ${APP_SECRET}` },
    response: {
      status: 400,
      data: { code: 10003, msg: "invalid app_id or app_secret" },
      config: { data: APP_SECRET },
    },
  });
}

/** 转换结果的所有字符串形式都不能带凭据。 */
function expectNoSecrets(text: string): void {
  expect(text).not.toContain(APP_SECRET);
  expect(text).not.toContain(APP_ID);
  expect(text).not.toContain("authorization");
}

describe("飞书传输错误转换", () => {
  it("丢弃请求配置、请求与响应对象", () => {
    const converted = toFeishuTransportError(axiosLikeError(), "飞书连接");

    const keys = Object.keys(converted);
    expect(keys).not.toContain("config");
    expect(keys).not.toContain("request");
    expect(keys).not.toContain("response");
    expect(keys).not.toContain("cause");
    expect(converted.cause).toBeUndefined();

    expectNoSecrets(JSON.stringify(converted));
    expectNoSecrets(String(converted));
    expectNoSecrets(converted.stack ?? "");
    expectNoSecrets(JSON.stringify({ error: converted }));
  });

  it("保留可读说明、平台码与 HTTP 状态码", () => {
    const converted = toFeishuTransportError(axiosLikeError(), "飞书连接");

    expect(converted).toBeInstanceOf(FeishuTransportError);
    expect(converted.message).toContain("飞书连接失败");
    expect(converted.message).toContain("invalid app_id or app_secret");
    expect(converted.message).toContain("平台码 10003");
    expect(converted.message).toContain("HTTP 400");
    expect(converted.code).toBe(10003);
    expect(converted.status).toBe(400);
  });

  it("toJSON 只输出安全字段", () => {
    const converted = toFeishuTransportError(axiosLikeError(), "飞书发送");

    expect(JSON.parse(JSON.stringify(converted))).toEqual({
      name: "FeishuTransportError",
      message: converted.message,
      code: 10003,
      status: 400,
    });
  });

  it("网络错误没有响应时只保留说明与错误码", () => {
    const raw = Object.assign(new Error("connect ETIMEDOUT"), { code: "ETIMEDOUT" });
    const converted = toFeishuTransportError(raw, "飞书连接");

    expect(converted.message).toContain("connect ETIMEDOUT");
    expect(converted.code).toBe("ETIMEDOUT");
    expect(converted.status).toBeUndefined();
    expect(Object.keys(converted).sort()).toEqual(["code", "name", "status"]);
  });

  it("已转换的错误不再重复包装", () => {
    const first = toFeishuTransportError(axiosLikeError(), "飞书连接");

    expect(toFeishuTransportError(first, "飞书发送")).toBe(first);
  });

  it("各调用点共用的包装函数都做转换", async () => {
    const actions = [
      "飞书连接",
      "飞书断开",
      "飞书发送",
      "飞书流式发送",
      "飞书自检",
      "飞书读取消息资源",
      "飞书读取被回复消息",
      "飞书更新卡片",
    ];

    for (const action of actions) {
      const error = await withTransportError(action, async () => {
        throw axiosLikeError();
      }).catch((caught: unknown) => caught);

      expect(error).toBeInstanceOf(FeishuTransportError);
      expectNoSecrets(JSON.stringify(error));
      expectNoSecrets(String(error));
      expect((error as Error).message).toContain(action);
    }
  });
});

describe("失败回执的错误信息", () => {
  const target: DeliveryTarget = {
    botId: "support-bot",
    channel: "feishu",
    tenantOrDomain: "tenant_test",
    chatId: "oc_test",
  };

  it("只使用转换后的说明与平台码", () => {
    const detail = errorDetailOf(toFeishuTransportError(axiosLikeError(), "飞书发送"));

    expect(detail.code).toBe("10003");
    expectNoSecrets(JSON.stringify(detail));
    expectNoSecrets(detail.message);

    const receipt = {
      id: "receipt_1",
      target,
      status: "failed",
      error: detail,
      createdAt: "2026-12-03T08:30:00.000Z",
    };

    expectNoSecrets(JSON.stringify(receipt));
  });
});
