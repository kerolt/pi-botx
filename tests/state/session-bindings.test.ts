import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { StateStore } from "../../src/core/state/store.ts";
import { bindingInput, targetKey } from "./fixtures.ts";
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

describe("SessionBindingRepository", () => {
  it("写入并查询会话绑定", () => {
    const input = bindingInput();
    const binding = store.bindings.upsert(input);

    expect(binding).toMatchObject(input);
    expect(binding.createdAt).toMatch(/Z$/);
    expect(binding.updatedAt).toBe(binding.createdAt);
    expect(store.bindings.findByTargetKey(targetKey)).toEqual(binding);
  });

  it("同一目标键重复写入视为更新并保留创建时间", () => {
    const first = store.bindings.upsert(bindingInput());
    const second = store.bindings.upsert(
      bindingInput({
        sessionFile: "/tmp/pi-im/sessions/support-bot/session-2.jsonl",
        personaId: "reviewer",
        personaSnapshot: "你是代码审查员。",
      }),
    );

    expect(second.createdAt).toBe(first.createdAt);
    expect(second.sessionFile).toBe("/tmp/pi-im/sessions/support-bot/session-2.jsonl");
    expect(second.personaId).toBe("reviewer");
    expect(second.personaSnapshot).toBe("你是代码审查员。");
    expect(store.bindings.list()).toHaveLength(1);
  });

  it("允许绑定没有话题线程", () => {
    const { threadId: _threadId, ...withoutThread } = bindingInput();
    const binding = store.bindings.upsert(withoutThread);

    expect(binding.threadId).toBeUndefined();
  });

  it("更新时清除不再存在的话题线程", () => {
    store.bindings.upsert(bindingInput());
    const { threadId: _threadId, ...withoutThread } = bindingInput();
    const binding = store.bindings.upsert(withoutThread);

    expect(binding.threadId).toBeUndefined();
  });

  it("按目标键排序列出绑定", () => {
    store.bindings.upsert(bindingInput({ targetKey: "b", chatId: "oc_b" }));
    store.bindings.upsert(bindingInput({ targetKey: "a", chatId: "oc_a" }));

    expect(store.bindings.list().map((binding) => binding.targetKey)).toEqual(["a", "b"]);
  });

  it("删除绑定并报告结果", () => {
    store.bindings.upsert(bindingInput());

    expect(store.bindings.delete(targetKey)).toBe(true);
    expect(store.bindings.delete(targetKey)).toBe(false);
    expect(store.bindings.findByTargetKey(targetKey)).toBeUndefined();
  });

  it("保存完整的人格定义快照", () => {
    const personaDefinition = JSON.stringify({
      id: "support-engineer",
      name: "支持工程师",
      systemPrompt: "你是负责构建问题的支持工程师。",
      skills: ["alpha"],
    });

    store.bindings.upsert(bindingInput({ personaDefinition }));

    expect(store.bindings.require(targetKey).personaDefinition).toBe(personaDefinition);
  });

  it("旧绑定没有完整定义时保持缺省", () => {
    store.bindings.upsert(bindingInput());

    expect(store.bindings.require(targetKey).personaDefinition).toBeUndefined();
  });

  it("查询不存在的绑定时 require 直接报错", () => {
    expect(() => store.bindings.require("missing")).toThrow("会话绑定不存在：missing");
  });
});
