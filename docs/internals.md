# 核心模块与运行机制

本文记录 `pimo` 核心层的契约、持久化状态库、Pi 会话运行时、网关调度和定时任务实现细节。整体模块边界见 [整体架构](./architecture.md)。

## 公共契约

| 模块 | 内容 |
|---|---|
| `contracts/primitives.ts` | 标识、时间戳与消息参与者 |
| `contracts/message.ts` | `InboundMessage`、`OutboundMessage` |
| `contracts/blocks.ts` | 文本、图片、文件与交互内容块 |
| `contracts/target.ts` | `DeliveryTarget` 与会话路由键 |
| `contracts/delivery.ts` | `DeliveryReceipt` |
| `contracts/interaction.ts` | `InteractionRequest`、回答与回答记录 |
| `contracts/channel.ts` | `ChannelAdapter`、渠道能力、连接状态与投递前检查 |
| `domain/bot.ts` | `Bot`、访问策略与忙碌策略 |
| `domain/persona.ts` | `PersonaPreset` 与人格 Frontmatter |

契约约束如下：

- 每个 Schema 关闭附加属性，出现未知字段即校验失败。
- 校验函数由 `createParser()` 生成，失败时抛出 `ContractError` 并携带字段路径。
- 时间戳统一为 UTC，格式为 `2026-12-03T08:30:00Z`。
- 会话路由键由 `deliveryTargetKey()` 生成，包含 Bot、渠道、租户、聊天和话题；租户字段只接受稳定标识字符，拒绝控制字符和分隔符。
- 媒体引用中的 `url` 只接受 `https`。
- 入站触发原因使用可辨识联合：`command` 必须携带命令名，`direct` 和 `mention` 不能携带。
- 投递回执区分 `delivered`、`failed` 和 `unknown`，结果未知时不自动重发。
- 投递写入前调用 `assertOutboundSupported()` 对照渠道能力拦截不支持的内容。
- 适配器的 `status()` 只返回内存中的连接状态与可选详情，不触发网络请求。
- Bot 只保存凭据引用，凭据值由独立凭据文件维护。
- Bot 的 `model` 可以省略，省略时继承 Pi 默认模型。
- 访问策略默认拒绝，群聊默认要求 @机器人。

## 状态库

状态库位于 `<dataDir>/state.db`，直接使用 Node.js 内置的 `node:sqlite`，不引入外部 SQLite 依赖。JSON 配置和 Markdown 人格是权威来源，数据库只保存运行状态与人格快照。

连接和迁移机制：

- 启用 `WAL` 日志模式、外键约束和 `busy_timeout`（默认 5,000 ms）。
- 迁移记录保存在 `schema_migrations`，每个版本在独立事务中执行，重复打开不会重复应用。
- 打开时校验已应用版本：未知版本、高于程序支持的版本或不连续的版本都会直接报错，并同时给出数据库版本和程序支持版本。
- 迁移 2 为 `turns` 建立部分唯一索引，保证每个 `target_key` 最多只有一条 `running` 记录。

核心表结构如下：

| 表 | 内容 |
|---|---|
| `session_bindings` | 按 `target_key` 保存 Pi Session 文件、人格 ID 与人格快照 |
| `inbound_events` | 以 `(bot_id, event_id)` 为主键的入站去重记录 |
| `turns` | 任务目标键、事件、状态、时间与错误 |
| `delivery_receipts` | 迁移 4 建立，保存 `delivered`、`failed` 与 `unknown` 回执 |
| `interactions` | 扩展交互请求的状态、回答者与回答内容 |
| `scheduled_jobs` / `scheduled_job_runs` | 迁移 7 建立、迁移 8 增加 `delivery`，保存定时任务定义与运行记录 |
| `chat_workspaces` | 迁移 9 建立，按聊天保存工作区覆盖 |

### 任务状态机与恢复

任务状态包括 `queued`、`running`、`succeeded`、`failed`、`unknown` 和 `cancelled`，转换规则如下：

- `queued` 只能转为 `cancelled` 或 `failed`。
- `running` 只能转为 `succeeded`、`failed`、`unknown` 或 `cancelled`。
- 终态不可变更。
- `running` 只能由 `claimNext` 产生；同一 `target_key` 已有 `running` 任务时，`claimNext` 返回 `undefined`，保证同一会话串行执行。

`StateStore` 提供三个基础仓储接口：

- `bindings`：`upsert`、`findByTargetKey`、`require`、`list`、`delete`。
- `inboundEvents`：`insert`（返回是否为首次接受）、`has`。
- `turns`：`enqueue`、`claimNext`、`updateState`、`find`、`listByTarget`、`listByState`、`countByState`、`recoverInterruptedTurns`。

启动恢复调用 `store.recoverAfterRestart()`：保留排队中的任务，把运行中的任务标为 `unknown` 并记录错误说明，返回标记数量和剩余排队数量。`store.info()` 返回 Schema 版本、日志模式、外键状态和 `busy_timeout`，供 `status` 和 `doctor` 使用。

## 会话运行时

运行时直接使用 `@earendil-works/pi-coding-agent` 1.7.0。`PiRuntime` 在进程内共享一个 `ModelRuntime`，每个聊天通过 `openSession()` 创建独立的 `AgentSession`。

会话文件存放在 `<dataDir>/sessions`：新建时由 `SessionManager` 生成，恢复时传入 `sessionFile` 重新打开同一会话。Bot 的 `model` 省略时使用 Pi 默认模型，指定时按 `provider` 和 `id` 解析，模型不可用直接报错；该配置只作为新会话的默认模型，恢复会话时沿用会话内保存的模型。

资源加载通过 `DefaultResourceLoader` 完成：

- 加载 agent directory 中的全局 extensions、skills、prompts 和 MCP 配置。
- `runtime.extensions` 和 `bots[].extensions` 控制加载哪些扩展，写法与合并规则见 [ADR 0025](./adr/0025-extension-selection.md)。
- 两级清单都为空时不限制；只有一级非空时按该级加载；两级都非空时取并集并按入口去重。
- 清单非空时只加载匹配的扩展入口，被排除的扩展不执行；`codemode`、`tool_search`、`mcp` 和 `ask-user` 四个内置扩展始终加载。
- 扩展清单在启动时解析一次，修改配置后需重启 `pimo` 才生效。
- 工作区项目信任保持关闭，不加载工作区 `.pi/extensions` 和项目本地资源。
- `PersonaPreset` 的 `skills` 通过 `skillsOverride` 过滤全局技能列表，`tools` 映射为会话的初始工具选择。
- IM 运行环境说明和人格快照追加到系统提示。

`SessionHandle` 提供以下操作：

- `submit`、`steer`、`abort`、`compact`、`setModel`、`setThinkingLevel`、`subscribe` 和 `dispose`。
- `submit` 支持附带 `RuntimeImage` 图片输入；会话忙碌或已有提交执行时直接拒绝，由网关决定排队或插话。
- `setModel` 和 `setThinkingLevel` 只影响当前会话，不写入全局默认值。
- `dispose` 之后调用任何公开方法都会抛出 `RuntimeError`。
- `subscribe` 把 SDK 事件转为 7 种统一事件：`text_delta`、`reasoning_delta`、`tool_start`、`tool_update`、`tool_end`、`settled` 和 `error`；所有订阅取消后断开 SDK 事件订阅。

## 网关调度

网关负责入站处理、访问控制、会话路由、持久队列和启停协调。启动前会校验每个 Bot 的 `personaId` 和 `credentialRef` 是否存在，缺失则拒绝启动。

### 入站与输入准备

入站消息先由 `InboundService` 校验：

1. 检查 Bot 是否存在并启用。
2. 检查发送者白名单、群聊白名单、命令允许列表、是否允许机器人消息，以及群聊是否满足 @机器人 或直接回复。
3. 业务拒绝返回 `accepted: false`，适配器数据错误仍由 Schema 校验抛出。
4. 同一 `(botId, eventId)` 只接受一次，重复事件返回未接受。

媒体准备在会话路由之前执行，避免图片缺失等错误创建空会话绑定：

- 入站图片必须提供 `localPath` 和 `mimeType`，网关读取文件转成 Base64 后作为 `RuntimeImage` 交给运行时。
- 文件附件以本地路径写入模型输入文本。
- 接受后的完整 `InboundMessage` 先写入 `turns.payload_json` 并入队（迁移 3），重启后可直接恢复排队任务。

### 会话路由与任务调度

- `SessionRouter` 按 `deliveryTargetKey` 查找绑定：首次创建会话时写入 `session_file` 和完整 `PersonaPreset` 定义（`persona_definition`），后续按绑定恢复同一会话。旧绑定缺少完整定义时，用 `persona_id` 和 `persona_snapshot` 构造兼容人格。
- `TurnScheduler` 受 `runtime.maxConcurrentTurns` 限制全局并发数：同一目标键串行执行，存在 `running` 或 `unknown` 任务时不领取后续任务。
- `unknown` 任务必须通过 `resolveUnknown(id, "retry" | "discard")` 显式处理：`retry` 放回队列，`discard` 标为取消。
- 网关输出三类 `GatewayEvent`：`turn_started`、携带 `turnId` 和 `targetKey` 的 `turn_event`，以及 `turn_finished`。终态写入集中在唯一出口，写库失败向上抛出。

### 启停顺序

网关把接收和调度拆分为独立阶段：

- 启动时：先恢复状态库（`running` 标为 `unknown`）并允许持久接收，再完成投递绑定和渠道启动，最后唤醒恢复队列。
- 停止时：先关闭入站接收和新任务领取，等待活跃任务及其投递完成，再断开渠道并关闭状态库。

## 定时任务运行机制

定时任务定义和运行记录保存在 SQLite 的 `scheduled_jobs` 与 `scheduled_job_runs` 表中：

- 任务不进入聊天回合，也不写入会话绑定。
- 每次到期由 `JobRunner` 在 `<dataDir>/sessions/jobs/<jobId>/` 下打开临时会话：`agent` 任务执行自包含 prompt，`command` 任务通过 `/bin/sh -c` 执行并收集标准输出。
- 结果只保留最后一次工具调用之后的助手文本，通过渠道适配器整条发出。
- 调度器按最小 `next_run_at` 设定单次定时器，单次上限 6 小时，系统时间跳变和长时间休眠后可自愈；任务增删改后立即重算定时器。
- 延迟不超过补跑窗口（默认 15 分钟）时补跑一次，超出窗口记为 `missed`。
- 同一任务同时只允许运行一次，跨任务并发受 `maxConcurrentRuns` 限制。
- 执行失败向目标聊天发送错误提示，连续失败 5 次自动暂停。
- `delivery` 为 `markdown` 时发送单条 Markdown 消息；为 `card` 时按渠道卡片格式发送（飞书渠道使用 card 2.0 卡片，以首个 Markdown 标题行作卡片标题，正文支持标题和列表并按每段 8,000 字符拆分元素）。渠道不支持卡片时本次运行判为失败。
- 在聊天内创建和修改任务通过 `job` 工具完成（权限以 Bot 管理员为准），`/job` 命令由网关直接执行，模型不可用时仍可停用任务。
