import { describe, expect, it } from "vitest";
import { COMMAND_NAMES, COMMAND_SPECS } from "../../src/core/contracts/commands.ts";
import { COMMAND_ALIASES } from "../../src/core/gateway/commands.ts";

describe("命令清单", () => {
  it("规范名与清单顺序一致且无重复", () => {
    expect(COMMAND_NAMES).toEqual(COMMAND_SPECS.map((spec) => spec.name));
    expect(new Set(COMMAND_NAMES).size).toBe(COMMAND_NAMES.length);
  });

  it("每条命令都有描述并以斜杠开头", () => {
    for (const spec of COMMAND_SPECS) {
      expect(spec.name.startsWith("/")).toBe(true);
      expect(spec.description.length).toBeGreaterThan(0);
    }
  });

  it("别名不出现在清单里", () => {
    for (const alias of Object.keys(COMMAND_ALIASES)) {
      expect(COMMAND_NAMES).not.toContain(alias);
    }
  });

  it("仅管理员命令被标记", () => {
    const adminOnly = COMMAND_SPECS.filter((spec) => spec.adminOnly === true).map(
      (spec) => spec.name,
    );

    expect(adminOnly).toEqual(["/init", "/model", "/workspace", "/job", "/preset", "/streaming"]);
  });
});
