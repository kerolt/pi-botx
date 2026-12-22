import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  type ExtensionCatalog,
  extensionSelectionSummary,
  extensionSelectionWarnings,
  patternKey,
  selectExtensions,
} from "../../src/core/runtime/extension-selection.ts";
import { PiRuntime } from "../../src/core/runtime/runtime.ts";
import type { SessionHandle } from "../../src/core/runtime/session-handle.ts";
import { botFor, persona, targetKey } from "./fixtures.ts";
import {
  createRuntimeEnv,
  type RuntimeTestEnv,
  removeRuntimeEnv,
  writeExtension,
  writeSkill,
} from "./helpers.ts";

const catalog: ExtensionCatalog = {
  agentDir: "/agent",
  entries: [
    {
      path: "/agent/extensions/alpha.ts",
      id: "file:extensions/alpha.ts",
      keys: ["file:extensions/alpha.ts", "file:extensions"],
    },
    {
      path: "/agent/extensions/tui-tools/index.ts",
      id: "file:extensions/tui-tools/index.ts",
      keys: ["file:extensions/tui-tools/index.ts", "file:extensions/tui-tools", "file:extensions"],
    },
    {
      path: "/agent/packages/pkg/index.ts",
      id: "npm:@scope/pkg#index.ts",
      keys: ["npm:@scope/pkg", "npm:@scope/pkg#index.ts"],
    },
  ],
};

describe("清单匹配", () => {
  it("两级都为空时不限制", () => {
    const selection = selectExtensions(catalog, [], []);

    expect(selection.unrestricted).toBe(true);
    expect(selection.selected).toHaveLength(3);
    expect(extensionSelectionSummary(selection)).toContain("不限制");
  });

  it("只写全局清单时加载匹配的入口", () => {
    const selection = selectExtensions(catalog, ["extensions/alpha.ts"], []);

    expect(selection.unrestricted).toBe(false);
    expect(selection.selected.map((item) => item.entry.id)).toEqual(["file:extensions/alpha.ts"]);
    expect(selection.selected[0]?.fromRuntime).toBe(true);
    expect(selection.selected[0]?.fromBot).toBe(false);
  });

  it("只写 Bot 清单时使用 Bot 清单", () => {
    const selection = selectExtensions(catalog, [], ["extensions/tui-tools"]);

    expect(selection.selected.map((item) => item.entry.id)).toEqual([
      "file:extensions/tui-tools/index.ts",
    ]);
    expect(selection.selected[0]?.fromBot).toBe(true);
  });

  it("两级都有内容时取并集并按入口去重", () => {
    const selection = selectExtensions(
      catalog,
      ["extensions/alpha.ts", "npm:@scope/pkg"],
      ["extensions/alpha.ts", "extensions/tui-tools"],
    );

    expect(selection.selected.map((item) => item.entry.id)).toEqual([
      "file:extensions/alpha.ts",
      "file:extensions/tui-tools/index.ts",
      "npm:@scope/pkg#index.ts",
    ]);
    expect(selection.selected[0]).toMatchObject({ fromRuntime: true, fromBot: true });
  });

  it("npm 标识忽略版本号", () => {
    expect(patternKey("npm:@scope/pkg@1.2.3", "/agent")).toBe("npm:@scope/pkg");
  });

  it("支持通配", () => {
    const selection = selectExtensions(catalog, ["extensions/*"], []);

    expect(selection.selected.map((item) => item.entry.id)).toEqual([
      "file:extensions/alpha.ts",
      "file:extensions/tui-tools/index.ts",
    ]);
  });

  it("把未知标识按层级写入诊断", () => {
    const selection = selectExtensions(catalog, ["extensions/missing.ts"], ["npm:unknown"]);

    expect(extensionSelectionWarnings(selection)).toEqual([
      "runtime.extensions 中的标识未匹配到扩展：extensions/missing.ts",
      "Bot extensions 中的标识未匹配到扩展：npm:unknown",
    ]);
  });
});

describe("清单在选择后进入会话", () => {
  let env: RuntimeTestEnv;
  let runtime: PiRuntime | undefined;
  let handle: SessionHandle | undefined;

  beforeEach(async () => {
    env = await createRuntimeEnv();
  });

  afterEach(async () => {
    handle?.dispose();
    handle = undefined;
    runtime = undefined;
    await removeRuntimeEnv(env);
  });

  async function start(extensions: string[]): Promise<void> {
    runtime = await PiRuntime.create({
      agentDir: env.agentDir,
      sessionDir: env.sessionDir,
      extensions,
    });
  }

  async function open(extensions?: string[]): Promise<SessionHandle> {
    if (runtime === undefined) {
      throw new Error("运行时尚未创建");
    }

    handle = await runtime.openSession({
      bot: botFor(env.workspace, extensions === undefined ? {} : { extensions }),
      targetKey,
      persona,
    });

    return handle;
  }

  function toolNames(sessionHandle: SessionHandle): string[] {
    return sessionHandle.session.getActiveToolNames();
  }

  it("全局清单只加载列出的扩展，内建扩展保持可用", async () => {
    await writeExtension(join(env.agentDir, "extensions"), "alpha", "alpha_probe");
    await writeExtension(join(env.agentDir, "extensions"), "beta", "beta_probe");
    await start(["extensions/alpha.ts"]);

    const sessionHandle = await open();

    expect(toolNames(sessionHandle)).toContain("alpha_probe");
    expect(toolNames(sessionHandle)).not.toContain("beta_probe");
    expect(
      sessionHandle.session.resourceLoader
        .getExtensions()
        .extensions.map((extension) => extension.path),
    ).toEqual(
      expect.arrayContaining([
        "<inline:codemode>",
        "<inline:tool_search>",
        "<inline:mcp>",
        "<inline:ask-user>",
      ]),
    );
  });

  it("Bot 清单在全局清单之上追加", async () => {
    await writeExtension(join(env.agentDir, "extensions"), "alpha", "alpha_probe");
    await writeExtension(join(env.agentDir, "extensions"), "beta", "beta_probe");
    await start(["extensions/alpha.ts"]);

    const sessionHandle = await open(["extensions/beta.ts"]);

    expect(toolNames(sessionHandle)).toContain("alpha_probe");
    expect(toolNames(sessionHandle)).toContain("beta_probe");
  });

  it("全局清单为空时只加载 Bot 清单", async () => {
    await writeExtension(join(env.agentDir, "extensions"), "alpha", "alpha_probe");
    await writeExtension(join(env.agentDir, "extensions"), "beta", "beta_probe");
    await start([]);

    const sessionHandle = await open(["extensions/beta.ts"]);

    expect(toolNames(sessionHandle)).not.toContain("alpha_probe");
    expect(toolNames(sessionHandle)).toContain("beta_probe");
  });

  it("目录标识匹配目录内的入口", async () => {
    await writeExtension(join(env.agentDir, "extensions", "tui-tools"), "index", "panel_probe");
    await start(["extensions/tui-tools"]);

    const sessionHandle = await open();

    expect(toolNames(sessionHandle)).toContain("panel_probe");
  });

  it("扩展清单不影响技能加载", async () => {
    await writeExtension(join(env.agentDir, "extensions"), "alpha", "alpha_probe");
    await writeSkill(env.agentDir, "alpha-skill", "Alpha 技能用于测试。");
    await start(["extensions/alpha.ts"]);

    const sessionHandle = await open();
    const skills = sessionHandle.session.resourceLoader
      .getSkills()
      .skills.map((skill) => skill.name);

    expect(skills).toContain("alpha-skill");
  });
});
