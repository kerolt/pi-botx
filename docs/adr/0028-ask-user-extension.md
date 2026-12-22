# 内置 ask-user 扩展

- 状态：已接受
- 日期：2026-12-22

## 背景

确认、单选、多选与文本输入的卡片请求由 `SessionHandle.uiContext` 发起，回答经 `InteractionCoordinator` 落库、投递和结算。请求只有在扩展调用 `ctx.ui.confirm` 等接口时才会进入 `SessionHandle.#pending`，没有对应登记的卡片回调会得到“回答未被接受”的结果。

`ask_user_question` 由外部扩展 `@juicesharp/rpiv-ask-user-question` 提供，在 pimo 的 RPC 模式下通过 `ctx.ui.select` 与 `ctx.ui.input` 使用单选、多选和文本卡片。外部扩展会随 Bot 的扩展清单变化，版本升级也可能改变工具名称与行为，pimo 自身需要逐步把向用户提问的能力收入内建实现。

## 决定

在 `createResourceLoader()` 的 `extensionFactories` 中新增 `ask-user` 内置扩展，与 `codemode`、`tool_search`、`mcp` 一起注册，`replaceable` 为 `true`。当前该扩展注册一个 `exposure: "model-only"` 的 `pimo-confirm` 工具，供模型在需要用户明确批准或拒绝时调用；后续向用户提问的工具在同一扩展工厂中继续注册，工具名均带 `pimo-` 前缀。

工具参数为 `title` 与 `message`，两者都限制长度并要求包含非空白字符，拼接后的提问不超过交互块的 4096 字符上限。工具处理函数调用 `ctx.ui.confirm(title, message, { signal })`，把工具调用的取消信号传给等待中的请求；批准时返回 `User approved the request.`，其余情况返回 `User did not approve the request.`，并在 `details` 中给出 `approved` 布尔值。会话没有可用交互界面时返回确认不可用的结果；定时任务会话由 `cancelUi` 立即按取消结算，同样返回未批准结果。

`pimo-confirm` 与外部扩展的 `ask_user_question` 使用不同工具名，两者可以同时加载。单选与文本卡片继续通过 `uiContext` 与现有外部扩展使用，命令与工具执行的限制交给操作系统权限与沙箱处理。

`replaceable` 规则按整个扩展判定：第三方扩展注册了某个内建扩展包含的任意同名工具时，整个内建扩展会被跳过。与外部扩展同名、需要外部实现优先的 drop-in 工具应放入独立的内置扩展工厂，避免影响同一扩展中的其他工具。

## 影响

- 每个会话默认看到 `pimo-confirm` 工具，不再依赖某个外部扩展是否调用 `ctx.ui.confirm`。
- 确认请求复用现有卡片、状态库、超时与回答校验链路，按钮文案保持“是”与“否”。
- `pimo-confirm` 工具是 `model-only`，不会出现在 `codemode` 脚本可调用的工具集合中。
- 外部扩展注册同名 `pimo-confirm` 工具时，`ask-user` 内置扩展按 `replaceable` 规则整体让位。
