# pimo

`pimo` 是独立的后台网关命令，通过 Pi SDK 管理会话，并通过可扩展的消息渠道适配器接入各类 IM 平台和客户端（当前内置飞书渠道）。

它与本地 `pi` 共享模型、凭据、扩展、技能和 MCP 配置，使用独立的后台进程与会话目录，提供以下能力：

- **多渠道消息接入与投递**：通过统一的渠道适配器契约支持接入不同消息平台或客户端；当前内置飞书渠道，支持文本、图片、文件、话题回复、流式卡片和斜杠命令面板同步。
- **多会话路由与持久队列**：按聊天与话题隔离 Pi 会话，同一会话串行执行、跨会话并行执行，支持重启恢复和入站去重。
- **Markdown 人格预设**：使用带 Frontmatter 的 Markdown 文件定义人格系统提示、技能过滤和初始工具集。
- **聊天控制命令与交互**：支持在聊天内执行 `/status`、`/new`、`/stop`、`/model`、`/workspace` 等控制命令，以及 Pi 扩展发起的卡片或文本交互提问。
- **定时任务**：支持基于 cron 或指定时间点运行 Agent 任务和 Shell 命令，并将结果推送到指定聊天。
- **本机 CLI 与服务管理**：通过 Unix Domain Socket 管理运行中的网关，支持 systemd 用户服务、日志查看、在线重载和一键升级。

## 环境要求

- Node.js 24
- pnpm 12

## 项目使用

### 安装

```bash
npm install -g @kerolt/pimo
pimo --version
```

包名为 `@kerolt/pimo`，安装后的命令为 `pimo`。此前安装过旧包 `@kerolt/pi-im` 时，请按下方“从 pi-im 迁移”步骤处理。

### 快速上手

1. 接入机器人（当前内置飞书渠道）：

   ```bash
   pimo bot add
   ```

   以飞书为例，终端会输出二维码和注册链接，扫码后可在飞书确认页创建新应用或选择已有应用，并自动写入凭据与管理员白名单。完成后请在飞书开发者后台确认长连接订阅和版本发布状态。

2. 启动网关服务：

   ```bash
   # 安装并启动 systemd 用户服务（后台常驻）
   pimo service install

   # 或前台运行（适合本地调试）
   pimo run
   ```

3. 检查运行与配置状态：

   ```bash
   pimo status
   pimo doctor
   ```

### 常用 CLI 命令

除 `migrate` 外，所有命令支持 `--json` 输出。完整命令说明见 [CLI 命令](./docs/cli.md)。

| 命令 | 作用 |
|---|---|
| `pimo run` | 前台运行网关，收到 `SIGINT` 或 `SIGTERM` 后等待活跃任务结束再退出 |
| `pimo start \| stop \| restart` | 启动、停止或重启 systemd 用户服务 |
| `pimo status` | 查看进程、渠道、队列、数据库和会话状态 |
| `pimo logs [--lines <n>]` | 查看 journald 中的最近日志 |
| `pimo doctor` | 检查配置版本、凭据权限、引用关系、数据库和 Pi 运行时 |
| `pimo bot list \| show \| add \| remove` | 查看、扫码添加或删除 Bot 配置 |
| `pimo bot connect \| disconnect \| test <id>` | 运行期连接、断开或测试指定 Bot 渠道 |
| `pimo persona list \| show \| create \| update \| remove` | 管理 Markdown 人格预设 |
| `pimo session list \| show \| bind \| unbind` | 查看、绑定或解绑聊天与 Pi 会话文件 |
| `pimo job list \| show \| add \| update \| remove \| pause \| resume \| run \| history` | 管理定时任务与运行记录 |
| `pimo send --bot <id> --chat <chatId> ...` | 通过运行中的服务向指定聊天主动发送消息 |
| `pimo service install \| status \| uninstall` | 安装、查看或卸载 systemd 用户服务 |

### 常用聊天命令

在聊天中输入以下命令由网关直接执行，不消耗模型调用（群聊需 @机器人 或直接回复触发）：

| 命令 | 作用 |
|---|---|
| `/help` | 列出可用命令 |
| `/status` | 查看 Bot、人格、会话、模型、上下文窗口和工作区 |
| `/new` | 解除当前会话绑定并新建会话 |
| `/stop` | 停止当前正在执行的回答 |
| `/steer <文字>` | 向正在执行的回答补充说明 |
| `/compact` | 压缩当前会话上下文 |
| `/preset [id]` | 查看或切换 Bot 默认人格（别名 `/persona`，切换仅管理员） |
| `/model [provider/id\|default]` | 查看、切换或重置默认模型（切换仅管理员） |
| `/workspace [路径\|default]` | 查看、切换或重置当前聊天工作区（切换仅管理员） |
| `/init <描述>` | 在当前聊天工作区生成 `AGENTS.md`（仅管理员） |
| `/job list\|pause\|resume\|remove` | 查看或管理当前聊天的定时任务（仅管理员） |
| `/history [1-30]` | 查看当前会话最近消息（默认 10 条） |

### 升级与从 pi-im 迁移

升级到最新稳定版：

```bash
pimo upgrade           # 安装 @kerolt/pimo@latest，已安装服务时自动重启
pimo upgrade --dry-run # 仅预览将执行的命令与重启计划
```

1.0.0 起包名由 `@kerolt/pi-im` 改为 `@kerolt/pimo`，命令改为 `pimo`，systemd 单元改为 `pimo.service`。旧版数据目录、配置、凭据、人格、状态库和会话均直接兼容，迁移步骤如下：

1. 执行 `npm install -g @kerolt/pimo`（新旧命令名不同，可暂时并存）。
2. 执行 `pimo migrate`，交互确认后停止并移除旧 `pi-im.service`、卸载 `@kerolt/pi-im`，再安装并启动 `pimo.service`。
3. 执行 `pimo status` 检查服务与渠道状态。

## 构建与开发

### 常用脚本

| 命令 | 作用 |
|---|---|
| `pnpm install` | 安装依赖 |
| `pnpm typecheck` | 检查源码和测试的类型 |
| `pnpm test` | 运行 Vitest 测试 |
| `pnpm lint` | 运行 Biome 格式与静态检查 |
| `pnpm build` | 用 `tsc` 构建到 `dist/` 并复制内置技能 |
| `pnpm check:pack` | 构建后校验 npm 发布产物清单 |

### 构建与发布

- `tsconfig.json` 负责生产构建，输出 ESM、source map 和类型声明到 `dist/`；`tsconfig.test.json` 仅用于测试类型检查。
- 模块边界与源码目录规划见 [整体架构](./docs/architecture.md)，`core` 不导入具体渠道 SDK。
- 推送到 `main` 分支和提交 PR 时自动执行 CI 验收；推送 `v<version>` 标签后自动通过 npm Trusted Publishing（GitHub OIDC）发布并创建 GitHub Release。

完整的测试约定、CI 规则和 npm 发布配置见 [构建、测试与发布](./docs/release.md)。

## 文档导航

| 文档 | 内容 |
|---|---|
| [整体架构](./docs/architecture.md) | 系统边界、源码结构、启动与消息处理流程、安全边界 |
| [配置、凭据与人格](./docs/configuration.md) | 环境变量、`config.json`、`credentials.json`、Markdown 人格与热重载 |
| [CLI 命令](./docs/cli.md) | 全部 CLI 子命令、systemd 服务、聊天控制命令、交互请求与主动投递 |
| [飞书渠道与投递](./docs/channel/feishu.md) | 扫码接入、长连接恢复、流式卡片、命令面板同步与 `topic_history` |
| [控制接口与单实例运行](./docs/control-api.md) | Unix Socket `/v1` HTTP/JSON 接口列表与单实例进程锁机制 |
| [核心模块与运行机制](./docs/internals.md) | 公共契约、SQLite 状态库、Pi 运行时、网关调度与定时任务引擎 |
| [构建、测试与发布](./docs/release.md) | TypeScript 构建、测试策略、CI 产物校验与 npm OIDC 发布流程 |
| [技术选型](./docs/technology-decisions.md) | 核心依赖与工程选型一览 |
| [术语表](./docs/glossary.md) | 项目内关键术语定义 |
| [架构决策记录](./docs/adr/) | 已接受的技术方案与演进记录（ADR 0001～0029） |
| [变更日志](./CHANGELOG.md) | 按版本整理的新增、变更与修复记录 |
