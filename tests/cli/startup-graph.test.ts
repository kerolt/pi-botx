import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";

const MAIN_PATH = new URL("../../src/cli/main.ts", import.meta.url);

/**
 * 允许 main.ts 静态导入的模块。它们只依赖 node: 内置模块，
 * 建立模块图的开销在毫秒级。
 */
const LIGHT_MODULES = [
  "../core/config/paths.ts",
  "../core/control/paths.ts",
  "./io.ts",
  "./manifest.ts",
  "commander",
];

async function readStaticValueImports(): Promise<string[]> {
  const source = ts.createSourceFile(
    fileURLToPath(MAIN_PATH),
    await readFile(MAIN_PATH, "utf8"),
    ts.ScriptTarget.ES2023,
    true,
    ts.ScriptKind.TS,
  );

  const specifiers = source.statements
    .filter(ts.isImportDeclaration)
    // 纯类型导入在编译后消失，不影响启动。
    .filter((declaration) => declaration.importClause?.isTypeOnly !== true)
    .map((declaration) => declaration.moduleSpecifier)
    .filter((node): node is ts.StringLiteral => ts.isStringLiteral(node))
    .map((node) => node.text);

  return [...new Set(specifiers)].sort();
}

describe("CLI 启动图", () => {
  it("main.ts 只静态导入轻量模块，命令实现在 action 内动态载入", async () => {
    expect(await readStaticValueImports()).toEqual(LIGHT_MODULES);
  });
});
