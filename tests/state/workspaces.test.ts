import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { StateStore } from "../../src/core/state/store.ts";
import { createTempDatabase, removeTempDatabase, type TempDatabase } from "./temp.ts";

let temp: TempDatabase;
let store: StateStore;

beforeEach(async () => {
  temp = await createTempDatabase();
  store = StateStore.open({ path: temp.path });
});

afterEach(async () => {
  store.close();
  await removeTempDatabase(temp);
});

describe("聊天工作区仓储", () => {
  it("使用真实 SQLite 写入、读取、更新和删除覆盖", () => {
    const created = store.workspaces.upsert("feishu:tenant:chat", "/tmp/workspace-a");
    expect(created).toMatchObject({
      targetKey: "feishu:tenant:chat",
      workspace: "/tmp/workspace-a",
    });
    expect(store.workspaces.findByTargetKey("feishu:tenant:chat")?.workspace).toBe(
      "/tmp/workspace-a",
    );

    const updated = store.workspaces.upsert("feishu:tenant:chat", "/tmp/workspace-b");
    expect(updated.workspace).toBe("/tmp/workspace-b");
    expect(store.workspaces.list()).toHaveLength(1);

    expect(store.workspaces.delete("feishu:tenant:chat")).toBe(true);
    expect(store.workspaces.findByTargetKey("feishu:tenant:chat")).toBeUndefined();
    expect(store.workspaces.delete("feishu:tenant:chat")).toBe(false);
  });
});
