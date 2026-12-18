import { Type } from "typebox";
import { describe, expect, it } from "vitest";
import { ContractError, createChecker, createParser } from "../../src/core/contracts/validation.ts";

const Schema = Type.Object(
  {
    id: Type.String({ minLength: 1 }),
    count: Type.Integer({ minimum: 0 }),
  },
  { additionalProperties: false },
);

describe("createParser", () => {
  it("返回符合 Schema 的输入", () => {
    const parse = createParser(Schema, "Sample");
    const value = { id: "a", count: 1 };

    expect(parse(value)).toBe(value);
  });

  it("抛出带路径与原因的 ContractError", () => {
    const parse = createParser(Schema, "Sample");

    try {
      parse({ id: "", count: -1 });
      expect.unreachable("校验应当失败");
    } catch (error) {
      expect(error).toBeInstanceOf(ContractError);
      const contractError = error as ContractError;
      expect(contractError.name).toBe("ContractError");
      expect(contractError.message).toContain("Sample 校验失败");
      expect(contractError.details.some((detail) => detail.startsWith("/id"))).toBe(true);
      expect(contractError.details.some((detail) => detail.startsWith("/count"))).toBe(true);
    }
  });

  it("报告根节点错误", () => {
    const parse = createParser(Schema, "Sample");

    try {
      parse("not an object");
      expect.unreachable("校验应当失败");
    } catch (error) {
      const contractError = error as ContractError;
      expect(contractError.details[0]).toMatch(/^\/: /);
    }
  });
});

describe("createChecker", () => {
  it("返回布尔结果", () => {
    const check = createChecker(Schema);

    expect(check({ id: "a", count: 2 })).toBe(true);
    expect(check({ id: "a", count: 2, extra: true })).toBe(false);
  });
});
