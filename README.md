# pi-botx

`pi-botx` 是独立的后台网关命令，通过 Pi SDK 管理会话，通过消息渠道适配器连接飞书。

当前版本提供飞书消息接入、Pi 会话运行、统一投递和本机 CLI。可以通过 CLI 管理 Bot 和 Markdown 人格。

## 环境要求

- Node.js 24
- pnpm 12

### 代理与飞书连接

Node 生态的 HTTP 客户端会读取 `HTTP_PROXY` 与 `HTTPS_PROXY` 环境变量。如果代理规则不能到达飞书域名，连接会在 TLS 阶段中断。需要把飞书域名加入 `NO_PROXY`：

```bash
export NO_PROXY="$NO_PROXY,open.feishu.cn,larksuite.com"
```

连接失败时错误信息只保留可读说明、平台返回码与 HTTP 状态码，不会包含请求体中的 `app_id` 与 `app_secret`。

### 长连接与连接恢复

飞书事件走 WebSocket 长连接。连接建立时绑定本机出口地址，主机换网（无线切有线、地址变更、VPN 重建）后旧连接无法转发到新路径；上游不可达时链路也可能在没有 `close` 事件的情况下失效。

恢复只依赖连接结果。`core/network` 的巡检每 30 秒读一次各 Bot 的连接状态，非 `connected` 就重建，覆盖三种无人接手的情形：切网后重建失败、SDK 自带重连次数用尽、半开连接。切网后最长约 70 秒恢复（ping 间隔 30 秒加超时 10 秒加一轮巡检）。

飞书通道启用了 10 秒的 `pingTimeout`：服务端每 30 秒下发一次 ping，10 秒内没有收到任何入站帧就判定链路失效并终止 socket，让半开连接也转成一次可观察的状态变化。

巡检与重建期间仍在继续；同一个 Bot 的上一轮重建结束时才进入下一轮。

## 安装

```bash
npm install -g @kerolt/pi-botx
pi-botx --version
pbx --version
```

包名为 `@kerolt/pi-botx`，安装后的命令为 `pi-botx`，同时提供别名 `pbx`。此前安装过 `@kerolt/pi-im` 时按“从 pi-im 迁移”章节处理。

## 从 pi-im 迁移

1.0.0 是破坏性变更：包名改为 `@kerolt/pi-botx`，命令名改为 `pi-botx` 与 `pbx`，systemd 单元改为 `pi-botx.service`，归属标记改为 `# X-PiBotx-Managed=pi-botx`。旧包 `@kerolt/pi-im` 停留在 0.10.0，`pi-im upgrade` 无法升级到新包。数据目录、默认工作区与环境变量名称保持不变，原配置、凭据、人格、状态库与会话直接可用。

1. 执行 `npm install -g @kerolt/pi-botx`。新包与旧包的 bin 名称不同，可以与旧包并存。
2. 执行 `pi-botx migrate`（`pbx migrate` 等价），确认后命令停止并移除旧 `pi-im.service`、卸载全局包 `@kerolt/pi-im`，再生成并启动 `pi-botx.service`。每一步完成后才进入下一步，失败时直接退出并说明失败位置，可以重新执行。
3. 执行 `pi-botx status` 检查服务与渠道状态。

## 常用脚本

| 命令 | 作用 |
|---|---|
| `pnpm install` | 安装依赖 |
| `pnpm typecheck` | 检查源码和测试的类型 |
| `pnpm test` | 运行 Vitest 测试 |
| `pnpm lint` | 运行 Biome 格式与静态检查 |
| `pnpm build` | 用 `tsc` 构建到 `dist/` |
| `pnpm check:pack` | 构建后校验 npm 产物清单 |

## 目录结构

```text
src/
├── core/
│   ├── contracts/     # 消息、投递、交互与渠道契约
│   ├── domain/        # Bot 与 PersonaPreset 配置
│   ├── config/        # 路径、配置、凭据加载
│   ├── persona/       # Markdown 人格加载
│   ├── state/         # SQLite 状态库、迁移与恢复记录
│   ├── runtime/       # Pi SDK 会话运行时
│   ├── gateway/       # 入站、访问控制、会话路由与调度
│   ├── network/       # 连接状态巡检与重连触发
│   ├── channel/       # 渠道管理器与静态工厂
│   ├── delivery/      # 统一投递与流式驱动
│   └── control/       # HTTP/JSON over Unix Socket 控制服务
├── channel/
│   └── feishu/        # 飞书渠道适配器
tests/
├── contracts/
├── domain/
├── config/
├── persona/
├── state/
├── runtime/
├── gateway/
├── network/
├── channel/
├── delivery/
├── channel-feishu/
├── control/
├── cli/
└── fixtures.ts
```

后续模块按 `docs/architecture.md` 的目录规划加入，`core` 不导入具体渠道 SDK。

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

契约规则：

- 每个 Schema 关闭附加属性，未知字段直接判定为校验失败。
- 校验函数由 `createParser()` 生成，失败时抛出 `ContractError` 并携带字段路径。
- 时间戳统一为 UTC，格式为 `2026-12-03T08:30:00Z`。
- 会话路由键由 `deliveryTargetKey()` 生成，包含 Bot、渠道、租户、聊天和话题；租户字段只接受稳定标识字符，控制字符和分隔符会被拒绝。
- 媒体引用中的 `url` 只接受 https。
- 入站触发原因使用可辨识联合：`command` 必须携带命令名，`direct` 和 `mention` 不得携带。
- 投递回执区分 `delivered`、`failed` 和 `unknown`，结果未知时不自动重发。
- 投递写入前用 `assertOutboundSupported()` 对照渠道能力拦截不支持的内容。
- 适配器的 `status()` 返回连接状态与可选详情，不触发网络请求。
- Bot 只保存凭据引用，凭据值由独立的凭据文件维护。
- Bot 的 `model` 可以省略，省略时继承 Pi 默认模型。
- 访问策略的默认值为拒绝，群聊默认要求 @机器人。

## 配置与凭据

默认路径基于 `PI_CODING_AGENT_DIR`，未设置时使用 `~/.pi/agent`：

| 数据 | 路径 |
|---|---|
| 普通配置 | `<dataDir>/config.json` |
| 机器人凭据 | `<dataDir>/credentials.json`，权限 `0600` |
| 人格文件 | `<dataDir>/personas/*.md` |

`config.json` 包含 `schemaVersion`（当前为 `1`）、`runtime.maxConcurrentTurns`（1 到 64，默认 4）、`runtime.extensions`、`runtime.jobs` 和 `bots` 数组。加载时校验 JSON 语法、Schema 与重复的 Bot ID，任一失败直接抛出 `ConfigError`。

`credentials.json` 按凭据引用名分组，字段值可以是字面值，也可以是 `{ "env": "NAME" }` 形式的环境变量引用。文件权限不是 `0600` 时拒绝读取；引用的环境变量缺失或为空时直接报错。写入先落同目录临时文件并设为 `0600`，再用 `rename` 原子替换目标文件。

人格文件使用 Markdown Frontmatter，由 `gray-matter` 解析：

```markdown
---
id: support-engineer
name: 支持工程师
description: 回答构建问题
---
你是负责构建问题的支持工程师。
```

Frontmatter 保存 `id`、`name` 和可选的 `description`，正文是人格系统提示。文件名必须与 `id` 一致，正文不能为空；ID 重复或任一文件解析失败都会整体报错。人格目录不存在时返回空集合。

## 状态库

状态库位于 `<dataDir>/state.db`，使用 Node.js 内置 `node:sqlite`，不引入额外 SQLite 依赖。JSON 配置与 Markdown 人格是权威来源，数据库只保存运行状态与人格快照。

连接使用 `WAL` 日志模式、外键约束和 `busy_timeout`（默认 5000 毫秒）。迁移记录在 `schema_migrations`，每个版本在独立事务中执行，重复打开不会重复应用。迁移 2 为 `turns` 建立部分唯一索引，保证每个 `target_key` 最多只有一条 `running` 记录。打开时会校验已应用版本：未知版本、高于程序支持的版本和不连续的版本直接报错，并同时给出数据库版本与程序支持版本。

| 表 | 内容 |
|---|---|
| `session_bindings` | 按 `target_key` 保存 Pi Session 文件、人格 ID 与人格快照 |
| `inbound_events` | 以 `(bot_id, event_id)` 为主键的入站去重记录 |
| `turns` | 任务目标键、事件、状态、时间与错误 |

任务状态为 `queued`、`running`、`succeeded`、`failed`、`unknown`、`cancelled`。状态转换受限：`queued` 只能进入 `cancelled` 或 `failed`，`running` 只能进入 `succeeded`、`failed`、`unknown` 或 `cancelled`，终态不可再变更。`running` 只能由 `claimNext` 产生；同一目标键已有 `running` 时，`claimNext` 返回 `undefined`，保证会话串行执行。`StateStore` 提供三个仓储：

- `bindings`：`upsert`、`findByTargetKey`、`require`、`list`、`delete`
- `inboundEvents`：`insert` 返回是否为首次接受，`has` 查询是否已接受
- `turns`：`enqueue`、`claimNext`、`updateState`、`find`、`listByTarget`、`listByState`、`countByState`、`recoverInterruptedTurns`

启动恢复调用 `store.recoverAfterRestart()`：排队任务保留，运行中的任务标记为 `unknown` 并记录错误说明，返回标记数量与剩余排队数量。`store.info()` 返回 Schema 版本、日志模式、外键状态与 `busy_timeout`，供后续 `status` 与 `doctor` 使用。

## 会话运行时

运行时直接使用 `@earendil-works/pi-coding-agent` 1.7.0。`PiRuntime` 在整个进程内共享一个 `ModelRuntime`，每个聊天通过 `openSession()` 创建独立的 `AgentSession`。

会话文件保存在 `<dataDir>/sessions`：新建时由 `SessionManager` 生成文件，恢复时传入 `sessionFile` 重新打开同一会话。Bot 的 `model` 省略时使用 Pi 默认模型，指定时按 `provider` 与 `id` 解析，模型不可用直接报错；该配置只作为新会话的默认模型，恢复会话时使用会话内保存的模型。

资源加载通过 `DefaultResourceLoader` 完成：

- 加载 agent directory 中的全局 extensions、skills、prompts 与 MCP 配置。
- `runtime.extensions` 与 `bots[].extensions` 控制加载哪些扩展，标识写法与合并规则见 ADR 0025。
- 两级清单都为空时不限制；只有一级非空时按该级加载；两级都非空时取并集并按入口去重。
- 清单非空时只加载匹配的扩展入口，被排除的扩展不执行；`codemode`、`tool_search` 与 `mcp` 三个内置扩展始终加载。
- 扩展清单在启动时解析一次，修改配置后需要重启 `pi-botx` 才生效。
- 工作区项目信任保持关闭，工作区 `.pi/extensions` 与项目本地资源不会加载。
- PersonaPreset 的 `skills` 通过 `skillsOverride` 过滤全局技能列表，`tools` 映射为会话的初始工具选择。
- IM 运行环境说明与人格快照追加到系统提示。

`SessionHandle` 提供 `submit`、`steer`、`abort`、`compact`、`setModel`、`setThinkingLevel`、`subscribe` 和 `dispose`。`submit` 支持附带 `RuntimeImage` 图片输入，会话忙碌或已有提交在执行时直接拒绝，由网关决定排队还是插话。`setModel` 与 `setThinkingLevel` 只影响当前会话，不写入全局默认值。`dispose` 之后调用任何公开操作都会抛出 `RuntimeError`。`subscribe` 把 SDK 事件转换为 `text_delta`、`reasoning_delta`、`tool_start`、`tool_update`、`tool_end`、`settled` 和 `error` 七种事件，全部订阅取消后断开 SDK 事件订阅。

运行时测试使用真实 Pi SDK、真实临时 agent directory 与真实扩展文件，不发起模型网络请求。

## 网关

网关负责入站处理、访问控制、会话路由与持久队列。

入站消息先经过 `InboundService` 校验：Bot 是否存在并启用、发送者是否在白名单、群聊是否在白名单、命令是否在允许列表、机器人消息是否允许，以及群聊是否 @机器人 或直接回复。业务拒绝返回 `accepted: false`，适配器错误仍由 Schema 校验抛出。同一 `(botId, eventId)` 只能接受一次，重复事件同样返回未接受。

入站图片必须使用 `localPath` 并提供 `mimeType`，网关读取文件为 Base64 后作为 `RuntimeImage` 交给运行时；文件内容以本地路径写入模型输入文本。输入准备在会话路由之前完成，缺失图片等错误不会创建空会话绑定。接受后的完整 `InboundMessage` 先写入 `turns.payload_json` 并入队（迁移 3），重启后可直接恢复 queued 任务。

`SessionRouter` 按 `deliveryTargetKey` 查找绑定：首次创建 Session 时写入 `session_file` 与完整 PersonaPreset 定义（`persona_definition`），之后按绑定恢复同一 Session。旧绑定没有完整定义时，用 `persona_id` 与 `persona_snapshot` 构造兼容人格。

`TurnScheduler` 按全局 `runtime.maxConcurrentTurns` 限制并行数量：同一目标键串行执行，存在 `running` 或 `unknown` 时不领取后续任务。`unknown` 必须调用 `resolveUnknown(id, "retry" | "discard")` 显式处理，`retry` 放回队列，`discard` 标记取消。启动时 `Gateway.start()` 恢复状态库（`running` 标记 `unknown`）并把 queued 任务交回调度器。

网关输出 `GatewayEvent`：`turn_started`、附带 `turnId` 与 `targetKey` 的 `turn_event`，以及 `turn_finished`。终端状态写入集中在唯一出口，状态库写入失败向上抛出；成功、失败与取消分别写入对应 Turn 终态。启动时校验每个 Bot 的 `personaId` 与 `credentialRef` 均存在，缺失直接拒绝启动。

网关测试使用真实 SQLite、真实 `PiRuntime` 与真实 input handler 扩展，不发起模型网络请求。

## 渠道与投递

`ChannelManager` 按静态工厂和启用的 Bot 创建渠道适配器，传递 Bot、凭据、入站回调与交互回调，汇总真实连接状态，并在停止时逆序关闭所有适配器。CLI composition 注册飞书工厂；测试与无渠道场景可以使用空注册表。

飞书适配器使用官方 `@larksuiteoapi/node-sdk` 1.77.0 的 `createLarkChannel()`：凭据字段为 `appId` 与 `appSecret`，关闭 SDK 会话队列，策略接收全部消息，并启用原始事件；`outbound.retry.maxAttempts` 设为 1，遵守结果未知时不重发。

适配器实现可选的 `syncCommands()`，通过 `channel.rawClient.request` 调用应用级接口 `/open-apis/application/v7/app_slash_commands`，把网关支持的命令对账到客户端输入 `/` 时展示的面板。接口按 `command`、`command_id` 与 `description.default_value` 返回条目，没有分页参数，单个应用最多 100 条命令。命令名不带前导斜杠，同名重复时平台返回平台码 40000000。对账规则：清单里缺少的创建，描述不同的按 `command_id` 更新，平台上有而清单没有的删除；单条失败不中断整轮。入站使用 SDK 标准化结果，覆盖文本、图片、文件、@、话题、回复与命令；聊天附件通过 `im.v1.messageResource.get` 以入站消息 ID 与 fileKey 读取，写入 `<dataDir>/media/<botId>`（目录 `0700`、文件 `0600`），媒体类型通过 `file-type` 识别，文件名只使用经过处理的平台输入。群聊回复会通过真实 API 读取被回复消息，确认发送者为当前 Bot；无法确认时仍会检查 @机器人，同时 @ 与引用其他成员时识别为 `mention`。出站支持 Markdown、图片、文件与流式卡片；部分成功时返回 `unknown` 回执并保留已发出的平台消息 ID。

入站同时保留平台消息 ID（`messageId`）与被引用消息 ID（`replyToMessageId`）。话题回复使用入站消息 ID 作为合法锚点并设置 `replyInThread`，首块与后续内容都留在原话题内；非话题消息只有第一块引用目标消息。

`ChannelAdapter` 扩展了 `stream(target, producer, options)` 契约，控制器提供 `append` 与 `setContent`；飞书实现直接调用 SDK 的 `channel.stream()`，不使用轮询模拟流式输出。

`DeliveryService` 订阅 `GatewayEvent`。支持流式的渠道在 `turn_started` 创建流，接收 `text_delta` 片段，并在 `turn_finished` 关闭流。飞书适配器把片段合成 SDK 使用的累计文本。整段投递渠道在结束时发送完整文本，失败和取消会附上通知。迁移 4 建立 `delivery_receipts`，保存 `delivered`、`failed` 和 `unknown` 三种回执。

网关将接收与调度拆开：启动时先允许持久接收并恢复状态库，投递绑定、渠道启动成功后才唤醒恢复队列；停止时先关闭入站与新任务领取，等待正在执行的任务及其投递完成，再断开渠道并关闭状态库。

控制接口的 `status.channels` 返回渠道管理器汇总的真实状态。渠道项在发生过面板同步时附带 `commands`（新增、更新、删除与失败名单）或 `commandPanelError`，两者都不改变 `state`。

测试使用真实 SDK 标准化、真实临时媒体文件、真实 SQLite、真实 `StreamCommandQueue` 与真实 Gateway 事件；入站与出站只测试纯转换，不注入传输替身。真实连接测试在设置 `PI_IM_FEISHU_APP_ID` 与 `PI_IM_FEISHU_APP_SECRET` 前保持跳过，不伪造连接成功。

## 控制接口与 CLI

控制服务使用 `node:http` 提供 HTTP/JSON over Unix Socket，默认路径为 `<dataDir>/control.sock`，创建后权限固定为 `0600`。

| 方法 | 路径 | 作用 |
|---|---|---|
| GET | `/v1/status` | 网关、渠道占位、队列、数据库与会话信息 |
| GET | `/v1/bots` | 列出机器人 |
| GET | `/v1/bots/:id` | 查看机器人配置 |
| GET | `/v1/personas` | 列出人格 |
| GET | `/v1/personas/:id` | 查看人格 |
| GET | `/v1/sessions` | 列出会话绑定 |
| GET | `/v1/turns/unknown` | 列出结果未知的任务 |
| POST | `/v1/turns/unknown/:id/resolve` | 请求体为 `retry` 或 `discard` |
| GET | `/v1/jobs` | 列出定时任务，可按 `botId` 过滤 |
| GET | `/v1/jobs/:id` | 查看任务定义与调度位置 |
| GET | `/v1/jobs/:id/runs` | 查看任务的运行记录 |
| POST | `/v1/jobs` | 创建任务 |
| POST | `/v1/jobs/:id` | 修改任务 |
| POST | `/v1/jobs/:id/pause` | 暂停任务 |
| POST | `/v1/jobs/:id/resume` | 恢复任务 |
| POST | `/v1/jobs/:id/run` | 立即执行一次 |
| POST | `/v1/jobs/:id/remove` | 删除任务与运行记录 |
| POST | `/v1/reload` | 重读配置、凭据与人格，合入新 Bot、新人格与配置改动 |

CLI 使用 Commander.js，包内提供 `pi-botx` 命令与 `pbx` 别名：

- `pi-botx run`：加载配置、凭据、人格、状态库与 `PiRuntime`，创建网关并启动控制 Socket，收到 `SIGINT` 或 `SIGTERM` 后优雅关闭。
- `pi-botx status`：查看网关状态。
- `pi-botx doctor`：检查配置文件、凭据权限、人格引用、凭据引用、数据库与 Pi 运行时。
- `pi-botx bot list | show <id>`。
- `pi-botx bot connect | disconnect | test <id>`：不重启进程地连接或断开指定 Bot 的渠道，或用最小权限接口检查凭据与网络；均通过控制服务执行，失败按 404/409/502 区分。
- `pi-botx persona list | show <id>`。
- `pi-botx session list | show <id>`。
- `pi-botx session bind | unbind`：把聊天绑定到已有 Pi 会话文件或解除绑定，通过控制服务执行；绑定后人格按 Bot 当前默认人格写入快照，同一会话文件不能被两个聊天共用。
- `pi-botx job list | show | add | update | remove | pause | resume | run | history`：管理定时任务，`add` 需要 `--bot`、`--chat`、`--title`、`--expression`，内容用 `--prompt-file` 或 `--command` 提供，`--delivery` 选择 `markdown` 或 `card`，省略时为 `markdown`。
- `pi-botx start | stop | restart`：操作已安装的 systemd 用户服务。
- `pi-botx logs [--lines <n>]`：读取 journald 中当前单元的最近记录。
- `pi-botx send --bot <id> --chat <chatId> [--thread] [--tenant] [--text|--text-file] [--image] [--file]`：通过运行中的服务主动发送消息，支持文本、图片与文件附件。
- `pi-botx service install | status | uninstall`：生成、查询与移除用户服务。
- `pi-botx migrate`：从旧版 `pi-im` 迁移，移除旧服务与旧全局包并安装启动新服务。
- `pi-botx upgrade [--dry-run]`：读取当前版本后执行 `npm install --global @kerolt/pi-botx@latest`，安装成功后读取实际版本，服务已安装时自动重启，未安装时跳过；`--dry-run` 只输出命令与重启计划，不安装不联网。升级不改数据库与配置，迁移在下次启动时自动完成。

配置文件按 `schemaVersion` 迁移：低于当前版本时先在同一个 `im` 目录写 `config.json.bak-<ISO8601>` 备份（权限 `0600`），在配置锁内迁移并原子回写；高于当前版本直接报错；迁移失败时原文件不变、不保留本次备份。已是当前版本不备份，首次运行无文件时返回默认配置。`pi-botx doctor` 会报告当前配置版本。

除 `migrate` 外，所有命令支持 `--json`；错误写入标准错误并返回非零退出码。CLI 通过 `socketPath` 访问控制服务，不开放 TCP 端口。控制接口与应用服务分离，后续 Web 传输可以复用同一组方法。

### 聊天控制命令

飞书聊天中支持以下命令，由网关直接分发，不进入 Pi 模型：

| 命令 | 作用 |
|---|---|
| `/help` | 列出可用命令 |
| `/status` | 查看 Bot、人格、会话、模型、上下文窗口与工作区 |
| `/new` | 解除当前会话绑定并释放缓存，旧会话文件与聊天工作区保留 |
| `/stop` | 停止当前正在执行的回答 |
| `/steer <文字>` | 向正在执行的回答补充说明 |
| `/compact` | 压缩当前会话上下文 |
| `/preset [id]` | 查看默认人格；带 id 时切换（别名 `/persona`，仅管理员） |
| `/model [provider/id\|default]` | 查看当前会话模型、默认模型与可用模型；切换或清除默认模型（仅管理员） |
| `/workspace [路径\|default]` | 查看当前聊天工作区；切换路径或设置为 Bot 默认工作区（仅管理员） |
| `/init <描述>` | 在当前聊天工作区生成 AGENTS.md（仅管理员） |
| `/job list\|pause\|resume\|remove` | 查看或管理当前聊天的定时任务（仅管理员） |
| `/history [1-30]` | 查看当前会话最近消息，默认 10 条 |

命令与普通消息一样遵守 Bot 的访问策略：群聊命令必须由渠道确认的 @机器人 或直接回复触发，`InboundTrigger.via` 记录该来源；命令标签本身不算 @。满足条件后，命令由网关直接执行，不进入模型。命令白名单在分发时校验，未授权与未知命令会得到可见提示，且都不会触发模型。未识别的斜杠文本由网关拦截，不会交给 Pi 扩展当终端命令执行。

`/new`、`/compact` 与 `/help`、`/status`、`/preset`、`/model`、`/history` 作为普通回合排队执行，因此会排在已有任务边界上；`/new` 在会话忙碌或队列非空时会拒绝。`/stop`、`/steer`、`/workspace` 与 `/init` 不进入串行队列，立即作用于当前会话；`/stop` 不清除排队消息，`/steer` 在空闲时提示直接发送。命令事件与普通消息共用持久去重，重复事件不会重复执行；命令回复失败只影响投递，不重放控制副作用。

`/preset` 不带参数返回当前默认人格与可用人格列表，只读，按命令白名单放行。`/preset <id>` 只允许 `access.admins` 中列出的发送者执行，其余人得到“只有管理员可以切换人格”的提示且不会写文件。切换时先在数据目录锁内读取 `config.json`、替换该 Bot 的 `personaId`、校验并原子写入，写盘成功后才更新内存中的 Bot；人格不存在、与当前默认人格相同时直接提示，不写文件；配置文件缺失或其中没有该 Bot 时命令失败并提示用 `pi-botx service restart` 重启服务，不凭内存快照补写。新会话使用新人格，已绑定的会话沿用创建时的人格快照，`/new` 后立即生效。命令别名与规范名都可用于命令白名单。

`/model` 不带参数返回当前会话模型（未建立会话时明确提示）、Bot 默认模型与按 provider 分组的可用模型，每个 provider 最多展示 10 个 ID，超出时注明剩余数量，没有任何可用模型时提示检查 Pi 的 `auth.json` 与 `models.json`。`/model <provider>/<id>` 仅管理员可执行，参数必须是单个 `provider/id`，格式不符只返回用法；模型未注册时返回不可用并附建议列表；与当前默认模型相同时提示无需切换且不写文件。`/model default` 清除 `bot.model`，回到 Pi 默认模型。切换与 `/preset` 共用同一把数据目录锁与原子写入：先写 `config.json`，成功后更新内存中的 Bot；只影响之后新建的会话，当前会话不发 `/new` 时继续使用原模型。

`/workspace` 不带参数显示当前聊天工作区、来源（聊天工作区或 Bot 默认）、Bot 默认路径与用法。工作区按聊天保存，同一群的所有话题与私聊共享同一个工作区设置。`/workspace <绝对路径或 ~/路径>` 仅 `access.admins` 可用，路径必须存在且是目录、长度不超过 4096，写入后释放当前话题的会话缓存，下一条消息在原会话文件上按新目录打开；`/workspace default` 将当前聊天的工作区设置为 Bot 默认工作区，生效路径为 `bot.workspace`，数据库通过删除该聊天的聊天级记录表示该设置。会话忙碌或队列非空时拒绝切换，`/new` 与 `session unbind` 保留聊天级工作区设置，不会把工作区切回 Bot 默认值；切回默认值需要显式执行 `/workspace default`。

`/init <描述>` 仅 `access.admins` 可用，会话忙碌或队列非空时拒绝。它在当前聊天工作区以独占方式创建 `AGENTS.md`，内容包含一级标题与描述文本；文件已存在时返回提示且不追加、不覆盖，其他写入错误向上抛出。写入成功后释放当前话题的会话句柄，下一条消息按新的系统提示重新打开同一会话文件。工作区切换、`/init` 写入与外部修改 `AGENTS.md` 都会在下一个回合开始时触发重新打开；正在执行的回合继续使用旧句柄，祖先目录中的 `AGENTS.md` 不纳入检查。

渠道可以按需注入自己提供的工具。飞书为会话注册 `topic_history` 工具，按需检索同一 Bot 同一群聊其他话题的会话消息，排除当前话题；`query` 按大小写不敏感的包含匹配过滤用户与助手文本，`limit` 限制返回总条数（1 到 30，默认 20），单条消息截断到 500 字符，总输出上限为 8000 字符。单个会话文件缺失或无法打开时在对应话题组内提示，其他话题继续返回。

`/history` 显示当前会话最近 10 条消息，`/history <n>` 显示最近 n 条（1 到 30 的整数，越界或非整数只提示用法）。每条包含角色（用户、助手、工具）与本地时间 `HH:MM`；内容超过 200 字时截断并标注“已截断”，工具结果只显示工具名，不输出参数与结果；思考等级、模型变更等非消息记录不会出现，分支按当前分支读取。没有已绑定会话时提示发送消息会自动创建，命令不创建会话，也不调用模型。会话文件损坏等读取失败会让回合失败并输出原因。

命令回复按渠道能力渲染。飞书把结果渲染为信息卡片：标题按结果类型配色（信息、成功、警告、错误），字段两项并排、长值占满整行，命令清单用两列对齐（左列命令与参数、右列说明），其余列表与说明放在正文段落，底部附用法提示。渠道声明的 `cards` 能力为假或 Bot 配置 `cards: false` 时，同一份内容由 `cardToText` 展平为 Markdown 文本，继续走原有的流式或整段发送；命令回合不会为卡片创建流式卡片。交互提问同样遵循这个开关：单选与确认用按钮卡片，正文不重复列出选项；多选与文本输入只有说明，由用户回复文字；关闭卡片后退为纯文本提问。

### 定时任务

任务定义存在状态库：迁移 7 建立 `scheduled_jobs` 与 `scheduled_job_runs`，迁移 8 增加 `delivery` 字段。任务不进入聊天回合，也不写会话绑定；每次到期由 `JobRunner` 在 `<dataDir>/sessions/jobs/<jobId>/` 下打开一个临时会话，`agent` 任务执行自包含的 prompt，`command` 任务用 `/bin/sh -c` 执行并取标准输出。结果只保留最后一次工具调用之后的助手文本，通过渠道适配器整条发出。

调度按 `next_run_at` 的最小值设定时器，单次上限六小时，系统时间跳变与长时间休眠都能自愈；任务增删改后立即重算定时器。迟到不超过补跑窗口（默认 15 分钟）时补跑一次，超出窗口记 `missed`；同一任务同时只允许一次运行，跨任务并发受 `maxConcurrentRuns` 限制。执行失败向目标聊天发提示，连续失败五次自动暂停。

`delivery` 取 `markdown` 或 `card`。`markdown` 发一条 Markdown 消息；`card` 发一张飞书 card 2.0 卡片，首个 Markdown 标题行做卡片标题，正文支持标题与列表，按每段 8000 字符拆成多个元素。渠道不具备卡片能力时本次运行按失败结算。

创建与修改在聊天内通过 `job` 工具完成，权限以 Bot 管理员为准；`/job` 命令由网关直接执行，模型不可用时仍可停用任务。

### 交互请求

Pi 扩展通过 `ctx.ui` 发起的 `select`、`confirm` 与 `input` 请求会变成聊天里的提问：网关把请求写入状态库的 `interactions` 表（状态 `pending`），再发到原聊天与话题。默认有效期为十分钟，扩展传入 `timeout` 时以该值为准。

飞书声明支持 `confirm`、`select` 与 `text` 三种交互，投递层按渠道能力二选一：支持的渠道发送一张交互卡片（标题“需要你回答”，`update_multi` 为 true，正文为 prompt；单选与确认的选项只在按钮上出现）；不支持的渠道发送纯文本提问，两种形态互斥。卡片上 `confirm` 渲染“是”“否”两个按钮（可用 `approveLabel` / `rejectLabel` 覆盖），单选 `select` 每个选项一个按钮，按钮值携带请求 ID 与回答；多选与 `text` 不使用按钮，正文列出选项或输入要求，按文字回复。

按钮点击通过飞书 `cardAction` 事件进入网关：适配器把按钮值严格解析成 `InteractionAnswer`（操作者 open_id 作为回答者），网关校验请求仍等待、回答类型与内容合法、操作者符合 Bot 访问策略（私聊需管理员或 `directUsers`，群聊需管理员或群聊在白名单，机器人操作者按 `respondToBots`，均不要求 @机器人），校验通过才结算并写库。随后适配器把结果卡片包进回调响应的 `card.type = raw` 带回，客户端直接替换原卡片：成功显示“已记录回答”与选择结果，业务拒绝显示原因。飞书在回调处理结束后才发出这条响应，处理器内部调 `message.patch` 会被它覆盖，所以卡片回写走响应体。重复点击与已过期、已取消的点击返回“已处理”一类拒绝结果，不二次结算。

文字回复同样可用：下一条非命令消息当作回答，私聊与群聊仍需发送者与群白名单，但不再要求 @机器人；机器人消息仍然拒绝。`confirm` 接受“是/确认/yes/y”与“否/取消/no/n”；`select` 接受序号或选项 ID，多选时用逗号、顿号或空格分隔；`text` 直接取消息全文并按 `maxLength` 校验。解析成功先把状态库写为 `answered` 并记录回答者与回答内容，再结算扩展侧的等待，然后回一条简短确认；解析失败只回用法提示，请求继续等待，且该句文本不会交给模型。

请求到期时网关把状态写为 `expired` 并按取消结算，扩展侧拿到 `undefined` 或 `false`，聊天里收到过期提示。会话释放或网关停止时，该会话等待中的请求全部标记为 `cancelled` 并同样按取消结算；重启时遗留的 `pending` 一律标记为 `cancelled`。同一目标键出现新的请求时，旧请求先被取消并结算。回答事件与普通消息共用持久去重，重复事件返回 `duplicate`，不会二次结算。

### systemd 用户服务

`pi-botx service install` 在 `<XDG_CONFIG_HOME>/systemd/user/pi-botx.service`（默认 `~/.config/systemd/user/`）生成单元：`WorkingDirectory` 为当前用户主目录，`PI_CODING_AGENT_DIR` 指向实际选中的 agent directory，`ExecStart` 使用解析后的 Node.js 与 CLI 入口绝对路径，并带上 `Restart=always`、`RestartSec=5`、`NoNewPrivileges=true` 与 `WantedBy=default.target`。写单元后依次执行 `systemctl --user daemon-reload`、`enable`、`start`。

单元带 `# X-PiBotx-Managed=pi-botx` 注释归属标记。安装前读取管理器实际选中的 `FragmentPath`：已有同名但来自其他路径的单元、或目标文件缺少归属标记时直接拒绝；只有带标记的单元允许覆盖。符号链接一律拒绝，避免通过链接读取或改写外部文件。检测到旧 `pi-im.service` 时，安装、启动与卸载直接报错并提示运行 `pi-botx migrate`。安装与卸载都不改变 linger，也不自动提权。

`service status` 解析 `systemctl --user show` 的稳定字段，报告管理器实际加载的单元路径与归属判定，并区分 `not_installed`、`running`、`stopped`、`activating`、`deactivating` 与 `failed`。`start`、`stop`、`restart` 只操作已加载、且 `FragmentPath` 指向带归属标记的普通文件的当前单元，未安装时直接报错。`logs` 通过 `journalctl --user -u pi-botx.service` 读取最近记录，文本与 JSON 都来自 journald，`journalctl` 非零退出码作为错误报告。

`service uninstall` 只允许交互运行；非交互会在任何副作用之前退出。确认交互后先停止、禁用并删除单元，再询问是否删除选中服务所属的 `im` 数据目录，默认保留；确认提示写入标准错误，标准输出只保留命令结果，不回显回答。删除前校验单元声明的 agent directory 与当前选择一致，确认后删除整个 `im` 目录（包括 pi-botx 的会话与凭据）；共享 Pi 的配置、凭据与会话都在该目录之外，不受影响。

### 单实例运行

`pi-botx run` 在读取配置与数据库之前先用 `proper-lockfile` 取得同一 agent directory 的进程锁，再占住控制 Socket；第二个进程会在恢复队列与连接渠道之前失败，异常退出后锁可回收。停止时先把控制服务置为不可用，保持 Socket 占用，等活跃任务、投递、渠道与状态库全部关闭后才释放 Socket 与进程锁，停止过程中的重叠启动同样会失败。清理陈旧端点时用 `lstat` 判断：符号链接、普通文件与不动错误一律保留，只有确认为 Socket 且连接返回 `ECONNREFUSED` 才删除；Socket 路径由 Node.js 在关闭服务器时自行移除，不做无条件删除。

### Bot 与人格管理

| 命令 | 作用 |
|---|---|
| `pi-botx bot add [--channel <id>] [--bot-id <id>] [--name <name>] [--persona <id>] [--workspace <dir>]` | 扫码添加 Bot；同一个应用再次扫码时改写已绑定 Bot 的凭据 |
| `pi-botx bot remove <id>` | 删除 Bot 配置 |
| `pi-botx persona create --file <md>` | 创建 PersonaPreset |
| `pi-botx persona update <id> --file <md>` | 用完整定义覆盖 PersonaPreset |
| `pi-botx persona remove <id>` | 删除 PersonaPreset |

PersonaPreset 输入是 Markdown Frontmatter 文件，按现有 TypeBox 校验；`persona update` 要求 Frontmatter ID 与目标一致。输入文件可以使用任意文件名，写入持久目录时统一按校验后的 ID 命名。

Bot 的完整定义只存在于 `config.json`，CLI 不接收 Bot 定义文件。需要批量改动模型、工作区、访问策略这类字段时，直接编辑 `config.json` 再调用 `POST /v1/reload` 或重启服务。`runtime.extensions` 与 `bots[].extensions` 只在启动时解析，修改后需要重启服务。凭据只从 `credentials.json` 读入，不会出现在进程列表或输出中；扫码添加与重绑会写入新的凭据值，文件保持 `0600`。删除 Bot 只删除配置，保留凭据与历史会话。删除仍被 Bot 引用的人格会被拒绝。

Bot 的 `cards` 字段控制是否使用卡片交互：省略或 `true` 时，渠道支持卡片就用卡片（命令回复、交互提问与流式输出），渠道声明不支持时自动退为文本；设为 `false` 时，即使渠道支持卡片也全部走纯 Markdown 文本，流式输出同时关闭。`pi-botx bot show` 显示当前取值。

空目录可以直接完成首次配置。CLI 校验配置后，用同目录的临时文件原子替换目标。多个 CLI 进程通过配置锁串行写入。进程异常退出后，配置锁可在过期时回收。

修改写入持久配置，由下一次 `pi-botx run` 加载生效；`POST /v1/reload` 会立即合入新 Bot、新人格与配置改动，并在渠道定义或凭据变化时重建连接。`bot list/show` 与 `persona list/show` 优先通过 Unix Socket 查询运行中的进程，只有确认控制服务未运行时才读取磁盘配置，因此启动前核验可以离线完成。

## 构建

`tsconfig.json` 负责构建，`tsc` 输出 ESM、source map、类型声明到 `dist/`，并保留 `core` 与 `cli` 的目录结构。`tsconfig.test.json` 只用于把 `tests/` 纳入类型检查，不参与构建。

## 发布

推送到 `main` 与提交合并请求时运行 `.github/workflows/ci.yml`：安装依赖后依次执行类型检查、测试、静态检查、构建，再用 `pnpm check:pack` 校验产物包含 `package.json`、`README.md`、`LICENSE` 与 `dist/cli/index.js`，并且不接受 `dist/` 与这三个文件之外的任何路径。

发布由 tag 触发，tag 形式为 `v<version>`，与 `package.json` 的 `version` 一致：

```bash
git tag v0.1.0
git push origin v0.1.0
```

`.github/workflows/publish.yml` 在 tag 上重跑同一组验收，再校验 tag 与版本一致、该版本尚未出现在 npm registry，然后用 `npm publish` 发布，成功后创建附 `tgz` 与 `SHA256SUMS` 的 GitHub Release。版本不一致或版本已存在时流水线直接失败。

发布认证使用 npm Trusted Publishing：工作流申请 GitHub OIDC 令牌，npm 用它换取短期发布凭证，provenance 自动生成，仓库不需要保存任何发布 token。首次发布前在 npmjs.com 的包设置里添加 GitHub Actions 类型信任发布者：组织或用户 `kerolt`、仓库 `pi-botx`、工作流文件名 `publish.yml`，并勾选允许 `npm publish`（新建配置默认只允许 `npm stage publish`）。新建的信任关系需要在两天内完成一次成功发布，否则会过期并需要重建。OIDC 发布要求 npm CLI 11.5.1 及以上，流水线会先用 `scripts/check-npm-version.js` 校验；`package.json` 的 `repository.url` 必须与 GitHub 仓库一致。

## 文档

Bot onboarding 使用 `pi-botx bot add` 的扫码入口。终端显示二维码和注册链接，扫码后由官方 `registerApp` 的确认页创建新应用或选择已有应用，返回所选应用的 `appId`、`appSecret` 与扫码用户 `open_id`。扫码用户成为管理员和私聊用户。确认页会预填消息收发需要的权限，以及命令面板需要的 `application:app_slash_command:read` 与 `application:app_slash_command:write`；是否授予由用户在该页面决定。选择已有应用时，确认页展示本次补齐的权限与事件差异，需要用户重新授权，该应用原有的订阅与版本状态由用户自行核对。选中的应用已经绑定过 Bot 时，`bot add` 不再新建机器人，而是把本次扫码得到的凭据写到那个 Bot 的凭据引用上，并把扫码人补进白名单。真实扫码完成后，需要在飞书开发者后台确认长连接订阅和版本发布状态。

已有应用需要这两个 scope 时，由用户自行在开发者后台的应用权限里添加。没有权限时面板同步失败只记录在渠道状态里，手打命令与消息收发不受影响。

命令面板写入后，飞书客户端约 3 到 5 分钟才显示新内容，重启客户端立即生效。

Bot 默认工作区为 `PI_IM_WORKSPACE` 或 `$HOME/.pi/im`。`PI_IM_DATA_DIR` 和全局 `--data-dir` 控制 pi-botx 数据目录，`PI_CODING_AGENT_DIR` 和 `--agent-dir` 继续控制 Pi 共享目录。运行中的服务可以通过 `POST /v1/reload` 读取配置改动，聊天可以使用 `/workspace` 设置聊天级工作区，使用 `/workspace default` 将当前聊天的工作区设置为 Bot 默认工作区。

设计文档位于 `docs/`，其中 `docs/architecture.md` 描述模块边界，`docs/adr/` 记录已接受的技术决定。
