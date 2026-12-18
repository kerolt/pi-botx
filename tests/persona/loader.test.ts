import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { PersonaPreset } from "../../src/core/domain/persona.ts";
import { PersonaError } from "../../src/core/persona/errors.ts";
import { indexPersonas, loadPersonaFile, loadPersonas } from "../../src/core/persona/loader.ts";
import { createTempDir, removeTempDir } from "../config/temp.ts";

let directory: string;
let personasDir: string;

beforeEach(async () => {
  directory = await createTempDir();
  personasDir = join(directory, "personas");
  await mkdir(personasDir);
});

afterEach(async () => {
  await removeTempDir(directory);
});

async function writePersona(fileName: string, content: string): Promise<string> {
  const filePath = join(personasDir, fileName);
  await writeFile(filePath, content, "utf8");
  return filePath;
}

describe("loadPersonaFile", () => {
  it("读取 Frontmatter 与正文", async () => {
    const filePath = await writePersona(
      "support-engineer.md",
      [
        "---",
        "id: support-engineer",
        "name: 支持工程师",
        "description: 回答构建问题",
        "---",
        "",
        "你是负责构建问题的支持工程师。",
        "",
      ].join("\n"),
    );

    const preset = await loadPersonaFile(filePath);

    expect(preset).toEqual({
      id: "support-engineer",
      name: "支持工程师",
      description: "回答构建问题",
      systemPrompt: "你是负责构建问题的支持工程师。",
    });
  });

  it("允许省略说明", async () => {
    const filePath = await writePersona(
      "plain.md",
      ["---", "id: plain", "name: 简洁人格", "---", "", "你是一个简洁的助手。"].join("\n"),
    );

    const preset = await loadPersonaFile(filePath);
    expect(preset.description).toBeUndefined();
    expect(preset.systemPrompt).toBe("你是一个简洁的助手。");
  });

  it("拒绝文件名与 ID 不一致", async () => {
    const filePath = await writePersona(
      "engineer.md",
      ["---", "id: support-engineer", "name: 支持工程师", "---", "", "正文"].join("\n"),
    );

    await expect(loadPersonaFile(filePath)).rejects.toThrow(
      "人格文件Frontmatter ID support-engineer 与文件名 engineer 不一致",
    );
  });

  it("拒绝非法的 Frontmatter YAML", async () => {
    const filePath = await writePersona(
      "broken.md",
      ["---", "id: [unclosed", "---", "", "正文"].join("\n"),
    );

    await expect(loadPersonaFile(filePath)).rejects.toThrow("Frontmatter 解析失败");
    await expect(loadPersonaFile(filePath)).rejects.toBeInstanceOf(PersonaError);
  });

  it("重复解析同一文件得到失败结果", async () => {
    const filePath = await writePersona(
      "broken.md",
      ["---", "id: [unclosed", "---", "", "正文"].join("\n"),
    );

    await expect(loadPersonaFile(filePath)).rejects.toThrow("Frontmatter 解析失败");
    await expect(loadPersonaFile(filePath)).rejects.toThrow("Frontmatter 解析失败");
  });

  it("拒绝缺少 Frontmatter 的文件", async () => {
    const filePath = await writePersona("plain.md", "只是正文，没有 Frontmatter。");

    await expect(loadPersonaFile(filePath)).rejects.toThrow(
      "Frontmatter 不符合 PersonaFrontmatter",
    );
  });

  it("拒绝未知的 Frontmatter 字段", async () => {
    const filePath = await writePersona(
      "extra.md",
      ["---", "id: extra", "name: 额外字段", "tags: [a]", "---", "", "正文"].join("\n"),
    );

    await expect(loadPersonaFile(filePath)).rejects.toThrow(
      "Frontmatter 不符合 PersonaFrontmatter",
    );
  });

  it("拒绝非法的人格 ID", async () => {
    const filePath = await writePersona(
      "upper.md",
      ["---", "id: Upper", "name: 大写 ID", "---", "", "正文"].join("\n"),
    );

    await expect(loadPersonaFile(filePath)).rejects.toThrow(
      "Frontmatter 不符合 PersonaFrontmatter",
    );
  });

  it("拒绝空正文", async () => {
    const filePath = await writePersona(
      "empty.md",
      ["---", "id: empty", "name: 空正文", "---", "", "   ", ""].join("\n"),
    );

    await expect(loadPersonaFile(filePath)).rejects.toThrow("人格文件正文为空");
  });
});

describe("loadPersonas", () => {
  it("按文件名顺序加载全部人格", async () => {
    await writePersona(
      "beta.md",
      ["---", "id: beta", "name: Beta", "---", "", "Beta 正文"].join("\n"),
    );
    await writePersona(
      "alpha.md",
      ["---", "id: alpha", "name: Alpha", "---", "", "Alpha 正文"].join("\n"),
    );

    const presets = await loadPersonas(personasDir);

    expect([...presets.keys()]).toEqual(["alpha", "beta"]);
    expect(presets.get("alpha")?.systemPrompt).toBe("Alpha 正文");
  });

  it("忽略非 Markdown 文件与子目录", async () => {
    await writePersona(
      "alpha.md",
      ["---", "id: alpha", "name: Alpha", "---", "", "正文"].join("\n"),
    );
    await writePersona("notes.txt", "不是人格文件");
    await mkdir(join(personasDir, "archive"));
    await writeFile(join(personasDir, "archive", "nested.md"), "嵌套内容", "utf8");

    const presets = await loadPersonas(personasDir);

    expect([...presets.keys()]).toEqual(["alpha"]);
  });

  it("目录不存在时返回空集合", async () => {
    const presets = await loadPersonas(join(directory, "missing"));

    expect(presets.size).toBe(0);
  });

  it("任一文件解析失败时整体失败", async () => {
    await writePersona(
      "alpha.md",
      ["---", "id: alpha", "name: Alpha", "---", "", "正文"].join("\n"),
    );
    await writePersona("broken.md", ["---", "id: [unclosed", "---", "", "正文"].join("\n"));

    await expect(loadPersonas(personasDir)).rejects.toThrow("Frontmatter 解析失败");
  });
});

describe("indexPersonas", () => {
  const preset: PersonaPreset = {
    id: "alpha",
    name: "Alpha",
    systemPrompt: "正文",
  };

  it("为每个人格建立 ID 索引", () => {
    const presets = indexPersonas([
      { filePath: join(personasDir, "alpha.md"), preset },
      {
        filePath: join(personasDir, "beta.md"),
        preset: { id: "beta", name: "Beta", systemPrompt: "正文" },
      },
    ]);

    expect([...presets.keys()]).toEqual(["alpha", "beta"]);
  });

  it("ID 重复时同时报告两个文件", () => {
    expect(() =>
      indexPersonas([
        { filePath: join(personasDir, "alpha.md"), preset },
        { filePath: join(personasDir, "duplicate.md"), preset },
      ]),
    ).toThrow("ID alpha 与");
  });
});
