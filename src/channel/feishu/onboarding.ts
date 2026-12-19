import { registerApp } from "@larksuiteoapi/node-sdk";
import type { ChannelOnboarding } from "../../core/contracts/channel.ts";

/** 飞书应用需要的租户权限。 */
export const FEISHU_TENANT_SCOPES = [
  "im:message.p2p_msg:readonly",
  "im:message.group_at_msg:readonly",
  "im:message.group_msg",
  "im:message:send_as_bot",
  "im:message:readonly",
  "im:resource",
  "im:message:update",
  "application:app_slash_command:read",
  "application:app_slash_command:write",
] as const;

export const feishuOnboarding: ChannelOnboarding = {
  channel: "feishu",
  label: "飞书 / Lark",
  connectionHint: "如果机器人收不到消息，请在开发者后台确认长连接订阅和版本发布状态。",
  applicationIdOf(credentials) {
    const appId = credentials.appId;

    return typeof appId === "string" ? appId : undefined;
  },
  async register({ signal, onQRCodeReady, onStatusChange }) {
    let switchedToLark = false;
    // 不传 createOnly，落地页同时提供创建新应用与选择已有应用两个入口。
    const registration = await registerApp({
      signal,
      source: "pi-botx",
      appPreset: { name: "Pi BotX 机器人", desc: "通过 pi-botx 接入的消息机器人" },
      addons: {
        preset: true,
        scopes: { tenant: [...FEISHU_TENANT_SCOPES] },
        events: { items: { tenant: ["im.message.receive_v1"] } },
        callbacks: { items: ["card.action.trigger"] },
      },
      onQRCodeReady,
      onStatusChange(info) {
        if (info.status === "domain_switched") {
          switchedToLark = true;
        }
        onStatusChange(info);
      },
    });

    const { client_id: appId, client_secret: appSecret, user_info: userInfo } = registration;
    const scanUserOpenId = userInfo?.open_id;
    if (!scanUserOpenId) {
      throw new Error(`飞书 / Lark 应用 ${appId} 已创建，但平台未返回扫码用户的 open_id`);
    }

    const tenantBrand = switchedToLark ? "lark" : (userInfo?.tenant_brand ?? "feishu");
    return {
      credentials: { appId, appSecret, ...(tenantBrand === "lark" ? { tenantBrand } : {}) },
      applicationId: appId,
      scanUserOpenId,
      tenantBrand,
      suggestedBotId: `feishu-${appId.slice(-6).toLowerCase()}`,
    };
  },
};
