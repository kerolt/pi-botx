import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { resolvePiImPaths } from "../../src/core/config/paths.ts";

describe("resolvePiImPaths", () => {
  it("使用 PI_CODING_AGENT_DIR 作为 agent directory", () => {
    const paths = resolvePiImPaths({ PI_CODING_AGENT_DIR: "/srv/pi-agent" });

    expect(paths.agentDir).toBe("/srv/pi-agent");
    expect(paths.dataDir).toBe(join("/srv/pi-agent", "im"));
    expect(paths.configPath).toBe(join("/srv/pi-agent", "im", "config.json"));
    expect(paths.credentialsPath).toBe(join("/srv/pi-agent", "im", "credentials.json"));
    expect(paths.personasDir).toBe(join("/srv/pi-agent", "im", "personas"));
  });

  it("支持自定义数据目录和默认工作区", () => {
    const paths = resolvePiImPaths({
      PI_CODING_AGENT_DIR: "/srv/pi-agent",
      PI_IM_DATA_DIR: "/srv/pi-data",
      PI_IM_WORKSPACE: "~/workspace",
      HOME: "/home/tester",
    });

    expect(paths.dataDir).toBe("/srv/pi-data");
    expect(paths.defaultWorkspace).toBe("/home/tester/workspace");
    expect(paths.configPath).toBe("/srv/pi-data/config.json");
  });
  it("把相对目录解析为绝对路径", () => {
    const paths = resolvePiImPaths({ PI_CODING_AGENT_DIR: "relative/agent" });

    expect(paths.agentDir).toBe(resolve("relative/agent"));
    expect(paths.agentDir.startsWith("/")).toBe(true);
  });

  it("未设置变量时使用 ~/.pi/agent", () => {
    const paths = resolvePiImPaths({});

    expect(paths.agentDir).toBe(join(homedir(), ".pi", "agent"));
    expect(paths.dataDir).toBe(join(homedir(), ".pi", "agent", "im"));
    expect(paths.configPath).toBe(join(homedir(), ".pi", "agent", "im", "config.json"));
  });

  it("空字符串按未设置处理", () => {
    const paths = resolvePiImPaths({ PI_CODING_AGENT_DIR: "" });

    expect(paths.agentDir).toBe(join(homedir(), ".pi", "agent"));
  });
});
