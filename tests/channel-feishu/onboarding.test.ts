import { describe, expect, it } from "vitest";
import { FEISHU_TENANT_SCOPES, feishuOnboarding } from "../../src/channel/feishu/onboarding.ts";

describe("飞书 onboarding 权限", () => {
  it("预填命令面板所需的两个 scope", () => {
    expect(FEISHU_TENANT_SCOPES).toContain("application:app_slash_command:read");
    expect(FEISHU_TENANT_SCOPES).toContain("application:app_slash_command:write");
  });

  it("渠道标识与展示信息保持稳定", () => {
    expect(feishuOnboarding.channel).toBe("feishu");
    expect(feishuOnboarding.label).toBe("飞书 / Lark");
  });
});
