import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { readPackageVersion } from "../../src/cli/commands/upgrade.ts";
import { readManifest } from "../../src/cli/manifest.ts";

interface PackageJson {
  name: string;
  bin: Record<string, string>;
  files: string[];
  publishConfig?: { access?: string };
}

async function readPackageJson(): Promise<PackageJson> {
  const raw = await readFile(new URL("../../package.json", import.meta.url), "utf8");

  return JSON.parse(raw) as PackageJson;
}

describe("包清单", () => {
  it("发布名与命令名分别声明", async () => {
    const manifest = readManifest();

    expect(manifest.name).toBe("@kerolt/pi-botx");
    expect(await readPackageVersion()).toBe("1.0.0");
    expect(manifest.version).toBe("1.0.0");
  });

  it("bin 指向构建后的 CLI 入口，产物只含 dist 与文档", async () => {
    const pkg = await readPackageJson();

    expect(pkg.bin).toEqual({
      "pi-botx": "dist/cli/index.js",
      pbx: "dist/cli/index.js",
    });
    expect(pkg.files).toEqual(["dist", "README.md", "LICENSE"]);
    expect(pkg.publishConfig).toEqual({ access: "public" });
  });
});
