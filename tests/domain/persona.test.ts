import { describe, expect, it } from "vitest";
import { parsePersonaFrontmatter, parsePersonaPreset } from "../../src/core/domain/persona.ts";
import { persona } from "../fixtures.ts";

describe("PersonaPreset", () => {
  it("接受完整的人格", () => {
    expect(parsePersonaPreset(persona)).toEqual(persona);
  });

  it("允许省略说明、技能和工具", () => {
    const minimal = {
      id: "plain",
      name: "简洁人格",
      systemPrompt: "你是一个简洁的助手。",
    };

    const parsed = parsePersonaPreset(minimal);
    expect(parsed.description).toBeUndefined();
    expect(parsed.skills).toBeUndefined();
  });

  it("拒绝空的人格正文", () => {
    expect(() => parsePersonaPreset({ ...persona, systemPrompt: "" })).toThrow(
      "PersonaPreset 校验失败",
    );
  });

  it("拒绝非法的人格标识", () => {
    expect(() => parsePersonaPreset({ ...persona, id: "Support Engineer" })).toThrow(
      "PersonaPreset 校验失败",
    );
  });
});

describe("PersonaFrontmatter", () => {
  it("只接受标识、名称和说明", () => {
    const frontmatter = { id: "support-engineer", name: "支持工程师", description: "构建支持" };
    expect(parsePersonaFrontmatter(frontmatter)).toEqual(frontmatter);
  });

  it("拒绝把人格正文放进 Frontmatter", () => {
    expect(() =>
      parsePersonaFrontmatter({
        id: "support-engineer",
        name: "支持工程师",
        systemPrompt: "你是支持工程师。",
      }),
    ).toThrow("PersonaFrontmatter 校验失败");
  });

  it("拒绝缺少名称的 Frontmatter", () => {
    expect(() => parsePersonaFrontmatter({ id: "support-engineer" })).toThrow(
      "PersonaFrontmatter 校验失败",
    );
  });
});
