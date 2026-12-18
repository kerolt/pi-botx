import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { removeImDataDir } from "../../src/cli/systemd/service.ts";

let root: string;
let agentDir: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "pi-im-uninstall-"));
  agentDir = join(root, "agent");
  await mkdir(join(agentDir, "im", "sessions"), { recursive: true });
  await mkdir(join(agentDir, "im", "personas"), { recursive: true });
  await writeFile(join(agentDir, "im", "config.json"), "{}\n", "utf8");
  await writeFile(join(agentDir, "im", "credentials.json"), "{}\n", {
    encoding: "utf8",
    mode: 0o600,
  });
  await writeFile(join(agentDir, "im", "state.db"), "db\n", "utf8");
  await writeFile(join(agentDir, "im", "sessions", "s1.jsonl"), "{}\n", "utf8");
  await writeFile(join(agentDir, "auth.json"), "{}\n", "utf8");
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

describe("确认后的数据删除范围", () => {
  it("删除整个 im 目录，含凭据与会话", async () => {
    await removeImDataDir(join(agentDir, "im"));

    await expect(readFile(join(agentDir, "im", "config.json"), "utf8")).rejects.toThrow();
    await expect(readFile(join(agentDir, "im", "credentials.json"), "utf8")).rejects.toThrow();
    await expect(readFile(join(agentDir, "im", "sessions", "s1.jsonl"), "utf8")).rejects.toThrow();

    // im 目录之外的普通 Pi 配置不受影响。
    expect(await readFile(join(agentDir, "auth.json"), "utf8")).toBe("{}\n");
  });

  it("目录不存在时保持安静", async () => {
    await expect(removeImDataDir(join(agentDir, "missing"))).resolves.toBeUndefined();
  });
});
