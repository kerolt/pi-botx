import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { removeStaleSocket } from "../../src/core/control/server.ts";

let root: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "pi-im-socket-"));
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

describe("陈旧控制端点清理", () => {
  it("保留普通文件并拒绝启动", async () => {
    const socketPath = join(root, "control.sock");
    await writeFile(socketPath, "not a socket", "utf8");

    await expect(removeStaleSocket(socketPath)).rejects.toThrow("不是 Socket");
    expect(await readFile(socketPath, "utf8")).toBe("not a socket");
  });

  it("移除确认无监听者的 Socket", async () => {
    const socketPath = join(root, "control.sock");
    const server: Server = createServer();

    await new Promise<void>((resolve) => {
      server.listen(socketPath, resolve);
    });
    await new Promise<void>((resolve, reject) => {
      server.close((error) => (error === undefined ? resolve() : reject(error)));
    });

    await removeStaleSocket(socketPath);

    await expect(readFile(socketPath)).rejects.toThrow();
  });

  it("拒绝移除仍在监听的 Socket", async () => {
    const socketPath = join(root, "control.sock");
    const server: Server = createServer();

    await new Promise<void>((resolve) => {
      server.listen(socketPath, resolve);
    });

    try {
      await expect(removeStaleSocket(socketPath)).rejects.toThrow("已被占用");
    } finally {
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error === undefined ? resolve() : reject(error)));
      });
    }
  });

  it("路径不存在时静默返回", async () => {
    await expect(removeStaleSocket(join(root, "missing.sock"))).resolves.toBeUndefined();
  });
});
