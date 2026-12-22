import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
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

let env: RuntimeTestEnv;
let runtime: PiRuntime;
let handle: SessionHandle | undefined;

beforeEach(async () => {
  env = await createRuntimeEnv();
  runtime = await PiRuntime.create({ agentDir: env.agentDir, sessionDir: env.sessionDir });
});

afterEach(async () => {
  handle?.dispose();
  handle = undefined;
  await removeRuntimeEnv(env);
});

async function open(): Promise<SessionHandle> {
  handle = await runtime.openSession({
    bot: botFor(env.workspace),
    targetKey,
    persona,
  });

  return handle;
}

describe("全球资源与系统提示", () => {
  it("发现 agentDir 中的全局扩展", async () => {
    await writeExtension(join(env.agentDir, "extensions"), "global-probe", "global_probe");

    const sessionHandle = await open();
    const extensions = sessionHandle.session.resourceLoader.getExtensions();

    expect(extensions.errors).toEqual([]);
    expect(sessionHandle.session.getActiveToolNames()).toContain("global_probe");
  });

  it("不加载工作区 .pi/extensions 中的项目扩展", async () => {
    const projectPath = await writeExtension(
      join(env.workspace, ".pi", "extensions"),
      "project-probe",
      "project_probe",
    );

    const sessionHandle = await open();
    const paths = sessionHandle.session.resourceLoader
      .getExtensions()
      .extensions.map((extension) => extension.path);

    expect(sessionHandle.session.getActiveToolNames()).not.toContain("project_probe");
    expect(paths.some((path) => path.includes("project-probe"))).toBe(false);
    expect(paths.some((path) => path.includes(projectPath))).toBe(false);
  });

  it("显式加载 codemode、tool_search、MCP 与 ask-user 内置扩展", async () => {
    const sessionHandle = await open();
    const paths = sessionHandle.session.resourceLoader
      .getExtensions()
      .extensions.map((extension) => extension.path);

    expect(paths).toEqual(
      expect.arrayContaining([
        "<inline:codemode>",
        "<inline:tool_search>",
        "<inline:mcp>",
        "<inline:ask-user>",
      ]),
    );
  });

  it("把 IM 上下文与人格快照追加到系统提示", async () => {
    const sessionHandle = await open();
    const prompt = sessionHandle.systemPrompt;

    expect(prompt).toContain("## IM 运行环境");
    expect(prompt).toContain("support-bot");
    expect(prompt).toContain(targetKey);
    expect(prompt).toContain("## PersonaPreset");
    expect(prompt).toContain(persona.systemPrompt);
  });

  it("按人格声明的技能过滤全局技能", async () => {
    await writeSkill(env.agentDir, "alpha", "Alpha 技能用于测试。");
    await writeSkill(env.agentDir, "beta", "Beta 技能用于测试。");

    handle = await runtime.openSession({
      bot: botFor(env.workspace),
      targetKey,
      persona: { ...persona, skills: ["alpha"] },
    });

    const skills = handle.session.resourceLoader.getSkills().skills.map((skill) => skill.name);

    expect(skills).toEqual(["alpha"]);
  });

  it("把人格声明的工具映射到会话工具选择", async () => {
    handle = await runtime.openSession({
      bot: botFor(env.workspace),
      targetKey,
      persona: { ...persona, tools: ["read"] },
    });

    const tools = handle.session.getActiveToolNames();

    expect(tools).toContain("read");
    expect(tools).not.toContain("bash");
    expect(tools).not.toContain("edit");
  });

  it("加载内建技能目录，并按人格声明的名称过滤", async () => {
    const builtinRoot = join(env.root, "builtin");
    const skillsDir = join(builtinRoot, "skills");

    await writeSkill(builtinRoot, "pi-im-jobs", "定时任务技能。");
    await writeSkill(builtinRoot, "other", "其他技能。");

    const withBuiltin = await PiRuntime.create({
      agentDir: env.agentDir,
      sessionDir: env.sessionDir,
      builtinSkillPaths: [skillsDir],
    });

    handle = await withBuiltin.openSession({
      bot: botFor(env.workspace),
      targetKey,
      persona: { ...persona, skills: ["pi-im-jobs"] },
    });

    const skills = handle.session.resourceLoader.getSkills().skills.map((skill) => skill.name);

    expect(skills).toEqual(["pi-im-jobs"]);
  });

  it("任务会话按目录覆盖保存会话文件，并在交互请求处直接取消", async () => {
    const handleForJob = await runtime.openSession({
      bot: botFor(env.workspace),
      targetKey: "job\u0001demo",
      persona,
      cwd: env.workspace,
      sessionDir: join(env.sessionDir, "jobs", "demo"),
      cancelUi: true,
      customTools: [],
    });

    expect(handleForJob.sessionFile).toContain(join("sessions", "jobs", "demo"));
    await expect(handleForJob.uiContext.confirm("确认", "继续吗？")).resolves.toBe(false);
    await expect(handleForJob.uiContext.select("选择", ["甲", "乙"])).resolves.toBeUndefined();
    await expect(handleForJob.uiContext.input("输入")).resolves.toBeUndefined();

    handleForJob.dispose();
  });
});
