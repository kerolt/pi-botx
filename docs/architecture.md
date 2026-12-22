# pimo 整体架构

## 边界

`pimo` 是独立的后台网关命令。它通过 Pi SDK 管理会话，通过统一的消息渠道适配器抽象接入各类 IM 平台与客户端；当前已实现飞书（`feishu`）渠道。

普通 `pi` 与 `pimo` 共享 agent directory 中的模型、凭据、扩展、技能和 MCP 配置。两者使用独立的进程和会话目录。

```mermaid
flowchart TB
    User["聊天用户"] --> Platform["消息平台 / 客户端（当前：飞书）"]
    Platform --> Adapter["渠道适配器（如 channel/feishu）"]
    Adapter --> Ingress["入站处理"]
    Ingress --> Queue["持久队列"]
    Queue --> Router["会话路由"]
    Router --> Runtime["Pi Session Runtime"]
    Runtime --> Session["AgentSession"]
    Session --> Resources["共享 Pi 资源"]
    Session --> Events["会话事件"]
    Events --> Delivery["出站与投递"]
    Delivery --> Adapter

    CLI["pimo CLI"] --> Control["Unix Socket 控制服务"]
    Control --> Gateway["Gateway"]
    Gateway --> Queue
    Gateway --> Router
    systemd["systemd 用户服务"] --> Process["pimo run"]
    Process --> Gateway
```

## 源码结构

```text
src/
├── core/
│   ├── contracts/
│   ├── config/
│   ├── state/
│   ├── domain/
│   ├── gateway/
│   ├── router/
│   ├── runtime/
│   ├── persona/
│   ├── interaction/
│   ├── network/
│   ├── delivery/
│   └── control/
├── channel/
│   └── feishu/
│       ├── sdk/
│       ├── inbound/
│       ├── outbound/
│       ├── streaming/
│       └── capabilities/
└── cli/
    ├── commands/
    ├── service/
    ├── control-client/
    └── composition/
```

依赖规则：

- `cli` 组合 `core` 和 `channel/feishu`。
- `channel/feishu` 只依赖 `core` 的公共契约。
- `core` 不导入具体渠道 SDK。
- 渠道通过静态注册表登记。
- 网关内部使用明确的 TypeScript 接口协作。

## 核心模块

| 模块 | 职责 |
|---|---|
| `contracts` | 消息、渠道、交互、投递和控制接口 |
| `config` | 加载 JSON 配置，校验 Schema，解析凭据引用 |
| `state` | SQLite 连接、迁移、仓储和事务 |
| `domain` | Bot、PersonaPreset、会话绑定和任务状态 |
| `gateway` | 入站鉴权、触发判断、去重、任务接收和队列 |
| `network` | 定时检查各 Bot 的连接状态，不健康时重建连接 |
| `router` | 根据 Bot、聊天和话题定位 Pi Session |
| `runtime` | 创建、恢复和释放 AgentSession |
| `persona` | 读取 Markdown 人格并组合系统提示 |
| `interaction` | 把扩展交互请求转换为消息平台交互 |
| `delivery` | 出站消息、主动投递和回执 |
| `control` | 面向 CLI 的 Unix Socket 服务 |
| `channel/feishu` | 飞书连接、消息转换、卡片、媒体和话题 |

## 启动流程

```mermaid
sequenceDiagram
    participant Systemd
    participant CLI as pimo run
    participant Core as Gateway
    participant DB as SQLite
    participant Channel as 渠道适配器（如飞书）

    Systemd->>CLI: 启动进程
    CLI->>Core: 加载配置与渠道注册表
    Core->>DB: 检查并执行迁移
    Core->>Core: 加载 Bot 与 PersonaPreset
    Core->>Core: 恢复未开始任务
    Core->>Core: 启动 Unix Socket
    Core->>Channel: 连接机器人
    Channel-->>Core: 连接成功
    Core-->>CLI: 服务就绪
```

## 消息处理流程

```mermaid
sequenceDiagram
    participant Channel as 渠道适配器（如飞书）
    participant Gateway
    participant DB as SQLite
    participant Queue
    participant Pi as AgentSession
    participant Delivery

    Channel->>Gateway: NormalizedMessage 与原始事件
    Gateway->>DB: 按事件 ID 持久去重
    Gateway->>Gateway: 校验发送者与触发规则
    Gateway->>DB: 保存入站任务
    Gateway->>Queue: 按会话入队
    Queue->>Router: 获取会话绑定
    Router->>Pi: 获取或恢复 AgentSession
    Queue->>Pi: 提交消息
    Pi-->>Delivery: 文本、推理和工具事件
    Delivery-->>Channel: 流式卡片或进度消息
    Pi-->>Delivery: agent_settled
    Delivery-->>Channel: 最终回答
    Delivery->>DB: 保存投递回执
```

## 命令面板

控制命令清单只在 `core/contracts/commands.ts` 定义一次，`/help` 文本与渠道原生命令面板共用同一份描述。`ChannelAdapter` 提供可选的 `syncCommands(commands)`，与 `probe?()` 一样挂在适配器上，不进入由路由使用的必需接口。

`ChannelManager` 在适配器启动成功后调用它；`start()` 与运行期 `connect()` 共用同一个私有激活方法，因此启动、手动连接和 `POST /v1/reload` 加入的新 Bot 都会触发。管理器不传清单时不调用，渠道不实现该方法时跳过。

面板同步为尽力而为：成功时 `ChannelRuntimeStatus.commands` 携带新增、更新、删除与失败名单，失败时 `commandPanelError` 携带原因，两者都不改变 `state`。渠道管理器只在内存中保留最近一次结果，不写入状态库。

飞书实现把传输层四个方法适配成窄端口，由 `reconcileSlashPanel()` 做纯函数对账：缺少的创建，描述不同的按 `command_id` 更新，清单外的删除；单条失败继续，列表读取失败抛出。命令名前导斜杠在提交前去掉，平台只接受裸名字。

## 会话模型

会话路由键由以下字段组成：

```text
botId + channel + tenantOrDomain + chatId + threadId
```

私聊、群聊和话题分别映射到独立的 Pi Session。

- 同一会话串行执行 Turn。
- 不同会话可以并行执行。
- 全局并发数由配置限制。
- 默认忙碌策略为排队。
- Bot 可以配置排队或插话。
- 插话使用 Pi 的 steering 机制。

每个 Session 记录创建时使用的 PersonaPreset ID 和内容快照。修改 Bot 的默认人格只影响之后新建的 Session。

## PersonaPreset

人格文件位于：

```text
<dataDir>/personas/*.md
```

文件使用 Markdown Frontmatter 保存 ID、名称和说明，正文是人格系统提示。

系统提示组合顺序：

1. Pi 基础系统提示。
2. 全局 `AGENTS.md`。
3. 项目上下文和项目 `AGENTS.md`。
4. IM 运行环境说明。
5. PersonaPreset 人格。
6. 当前用户消息。

人格通过 `DefaultResourceLoader.appendSystemPromptOverride()` 注入。模型、工作区和访问策略属于 Bot 配置。

运行时只加载 agent directory 中的全局 extensions、skills、prompts 和 MCP 配置。工作区加载 `AGENTS.md` 等上下文文件，项目本地扩展和技能保持关闭。

`runtime.extensions` 与 `bots[].extensions` 进一步选择加载哪些扩展，详见 ADR 0025。两级清单都为空时不限制；只有一级非空时按该级加载；两级都非空时取并集并按入口去重。清单非空时只加载匹配的入口，被排除的扩展不执行；`codemode`、`tool_search`、`mcp` 与 `ask-user` 四个内置扩展始终加载。清单在启动时用 Pi 的包管理器解析一次，修改配置后需要重启 `pimo`。

## 持久化

`agentDir` 是 Pi 的共享目录，由 `PI_CODING_AGENT_DIR` 与 `--agent-dir` 控制。`dataDir` 是 pimo 自己的数据目录，默认 `<agentDir>/im`，由 `PI_IM_DATA_DIR` 与全局 `--data-dir` 控制。运行时由启动层把 `<dataDir>/sessions` 显式传给 `PiRuntime`。

| 数据 | 位置 |
|---|---|
| 普通配置 | `<dataDir>/config.json` |
| 机器人凭据 | `<dataDir>/credentials.json`，权限 `0600` |
| 人格文件 | `<dataDir>/personas/` |
| 网关状态 | `<dataDir>/state.db` |
| Pi 会话 | `<dataDir>/sessions/` |
| 控制接口 | `<dataDir>/control.sock` |

SQLite 保存会话绑定、入站事件、任务队列、交互请求、投递回执、人格快照与定时任务定义和运行记录。Bot 配置以 JSON 文件为权威来源，数据库通过 botId 引用。

凭据不写入数据库、普通配置或日志。CLI 默认只显示凭据配置状态。

## 故障恢复

- 尚未开始的任务在重启后恢复。
- 已经开始但结果不确定的任务标记为 `unknown`。
- 会话遇到 `unknown` 任务后暂停，等待用户选择重试、丢弃或新建会话。
- 已接受的入站消息使用平台事件 ID 去重。
- 投递结果不确定时停止自动重发。
- 定时任务重启时把遗留的执行中记录标为 `unknown`，并按 `next_run_at` 继续调度。
- systemd 负责进程退出后的重启。

## 安全边界

工具使用当前操作系统用户的权限。

访问控制包含：

- Bot 管理员。
- 私聊用户白名单。
- 群聊白名单。
- 命令权限。
- 机器人群聊触发规则。

工作区路径用于 Pi 的文件工具和项目资源发现，不作为操作系统沙箱。

## 控制接口

CLI 通过 Unix Domain Socket 发送 HTTP/JSON 请求。Socket 只允许当前用户访问。

控制接口提供服务状态、Bot、人格、会话和主动投递操作。请求与响应使用 TypeBox Schema 校验，资源路径使用 `/v1` 前缀。

未来 Web 模块在网关进程内复用控制应用服务，通过 REST/JSON 处理命令，通过 SSE 推送状态和事件。

## 工作区与运行期接入

聊天工作区保存在 SQLite 的 `chat_workspaces` 表中，迁移版本 9 从旧 `target_workspaces` 表复制无话题段的记录并删除旧表。工作区按聊天级键保存，同一群的所有话题共享同一个工作区设置，私聊沿用原有目标键。Bot 默认工作区来自 `PI_IM_WORKSPACE` 或 `$HOME/.pi/im`。`/workspace <绝对路径或 ~/路径>` 只允许管理员执行，`/workspace default` 将当前聊天的工作区设置为 Bot 默认工作区，生效路径为 `bot.workspace`，数据库通过删除该聊天的聊天级记录表示该设置；`/new` 与 `session unbind` 保留聊天级工作区设置。

`/init <描述>` 只允许管理员执行，在当前聊天工作区以独占方式创建 `AGENTS.md`，文件已存在时返回提示且不修改。`SessionRouter` 为每个打开的会话记录 cwd 与工作区根目录 `AGENTS.md` 的存在状态、`mtimeMs` 与 `size`；工作区切换、`/init` 写入或外部编辑 `AGENTS.md` 后，下一个回合会在同一条会话文件上重新打开新条件，祖先目录中的文件不参与检查。

渠道通过 `ChannelToolkit` 向核心注册自己的工具集合，`Gateway` 按 `bot.channel` 查表并把渠道工具与核心 `job` 工具并列注入会话。飞书渠道提供 `topic_history` 工具，按需检索同 Bot 同群其他话题的会话分支文本，支持关键字过滤、条数限制与字符上限；单个会话文件读取失败只在该话题组内提示。跨话题检索按需调用，信息不常驻系统提示。

`POST /v1/reload` 由控制服务按顺序读取新配置，加入新人格与新 Bot，用配置文件中的定义替换已加入的 Bot，并在渠道定义或凭据变化时断开后重连。扫码 onboarding 完成后，CLI 会调用这个接口。

## 构建与运行

- 项目发布为 npm 包 `@kerolt/pimo`，使用全局安装，安装后的命令为 `pimo`。
- pnpm 管理依赖和脚本。
- TypeScript 使用一个 `tsconfig.json`。
- `tsc` 输出 ESM、source map 和类型声明。
- Vitest 运行测试。
- Biome 负责格式化和静态检查。
- Node.js 24 执行 `dist/cli/index.js`。
- systemd 用户服务在用户登录后执行 `pimo run`，不启用 linger。
- journald 收集日志。
- `pimo upgrade` 通过 npm 升级到最新稳定版并自动重启服务。旧安装通过 `pimo migrate` 移除旧服务与旧包。
- 启动时自动迁移数据库和配置，配置迁移前创建备份。
