import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { withDataDirLock } from "../../src/core/config/store.ts";

let root: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "pi-im-lock-"));
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

describe("配置锁", () => {
  it("同一目录的并发调用逐个执行", async () => {
    let active = 0;
    let maxActive = 0;

    const work = async (): Promise<void> => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      await new Promise((resolve) => setTimeout(resolve, 50));
      active -= 1;
    };

    await Promise.all([
      withDataDirLock(root, work),
      withDataDirLock(root, work),
      withDataDirLock(root, work),
    ]);

    expect(maxActive).toBe(1);
  });

  it("同一调用链的嵌套不会死锁", async () => {
    const order: string[] = [];

    await withDataDirLock(root, async () => {
      order.push("outer-start");

      await withDataDirLock(root, async () => {
        order.push("inner");
      });

      order.push("outer-end");
    });

    expect(order).toEqual(["outer-start", "inner", "outer-end"]);
  });

  it("不同目录互不阻塞", async () => {
    const other = join(root, "other");
    let active = 0;
    let maxActive = 0;

    const work = async (): Promise<void> => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      await new Promise((resolve) => setTimeout(resolve, 80));
      active -= 1;
    };

    await Promise.all([withDataDirLock(root, work), withDataDirLock(other, work)]);

    expect(maxActive).toBe(2);
  });
});
