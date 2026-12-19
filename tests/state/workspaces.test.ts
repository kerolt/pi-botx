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
  it("按 chatKey 写入、读取、覆盖和删除", () => {
    const chatKey = "support-bot\u0001feishu\u0001tenant-100\u0001oc_group\u0001";
    const created = store.workspaces.upsert(chatKey, "/tmp/workspace-a");

    expect(created).toMatchObject({
      chatKey,
      workspace: "/tmp/workspace-a",
    });
    expect(store.workspaces.findByChatKey(chatKey)?.workspace).toBe("/tmp/workspace-a");

    const updated = store.workspaces.upsert(chatKey, "/tmp/workspace-b");
    expect(updated.chatKey).toBe(chatKey);
    expect(updated.workspace).toBe("/tmp/workspace-b");
    expect(store.workspaces.list()).toHaveLength(1);
    expect(store.workspaces.list()[0]?.chatKey).toBe(chatKey);

    expect(store.workspaces.delete(chatKey)).toBe(true);
    expect(store.workspaces.findByChatKey(chatKey)).toBeUndefined();
    expect(store.workspaces.delete(chatKey)).toBe(false);
  });
});
