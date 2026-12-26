# Changelog

本项目的所有重要变更都将记录在此文件中。

格式基于 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)，版本号遵循 [语义化版本](https://semver.org/lang/zh-CN/)。

## [未发布]

## [1.2.0] - 2026-12-26

### 新增

- 新增退出与恢复生命周期提示：支持通过 systemd `ExecStopPost` 调用 `pimo notify-exit` 发送退出提示，主进程启动并恢复渠道连接后发送恢复提示（ADR 0029）。
- 核心契约新增 `LifecycleNotice`、`ChannelNoticeClient` 与 `ChannelAdapterFactory.createNoticeClient?`；飞书渠道实现无长连接的 HTTP 提示客户端。
- 生命周期通知仅自动发现与启用 Bot 交互过的用户私聊，支持配置 `runtime.lifecycle`（`notifyOnExit`、`notifyOnStart`、`cooldownSeconds`）及运行期 `reload` 刷新。
- 状态库升级至迁移版本 10，为 `inbound_events` 增加并回填 `conversation_type`，新增 `lifecycle_events` 与 `lifecycle_notice_deliveries` 表，提供实例幂等、离线去重与异常冷却机制。
- `pimo status` 与 `pimo doctor` 增加生命周期开关、最近事件、渠道提示能力以及 `pimo.service` 缺失 `ExecStopPost` 的检查。

### 修复

- 修复交互卡片提交后结果卡片不展示原提问正文的问题。
- 统一 CLI 与聊天提示中的人类可读时间展示为 UTC+8 格式（`YYYY-MM-DD HH:mm:ss`）。

## [1.1.0] - 2026-12-22

### 新增

- 内置 `ask-user` 扩展，默认向会话提供 `pimo-confirm` 确认工具（ADR 0028）。
- 飞书交互卡片升级为卡片 2.0 原生表单组件。

### 变更

- 项目正式定名为 `pimo`（npm 包名 `@kerolt/pimo`、CLI 命令 `pimo`、systemd 单元 `pimo.service`）。
- 将聊天命令回复重构为平台无关的结构化回复模型。
- 精简 `README.md` 并拆分细化项目文档，统一内建技能与文档命名。

## [1.0.1] - 2026-12-20

### 变更

- 调整应用级命令面板中的指令展示顺序。

### 修复

- 简化 `/new` 命令描述。
- 移除聊天命令回复中的工作区来源字段。

## [1.0.0] - 2026-12-19

### 变更

- 项目由 `pi-im` 升级更名为 `pi-botx`（后续在 `1.1.0` 定名为 `pimo`）。

## [0.10.0] - 2026-12-19

### 新增

- 工作区设置调整为聊天级共享（状态库迁移版本 9，`chat_workspaces`），新增 `/init` 命令在工作区生成 `AGENTS.md`，支持 `AGENTS.md` 变化后自动重开会话（ADR 0026）。
- 新增渠道工具契约与飞书跨话题历史检索工具 `topic_history`。

### 变更

- 源码内部模块导入路径统一改用 `.ts` 扩展名。

## [0.9.0] - 2026-12-14

### 新增

- 支持在全局配置与 Bot 级别按模式选择加载的 Pi 扩展（ADR 0025）。

### 修复

- 网络连接巡检改为按真实连接状态自动恢复渠道长连接。

## [0.8.0] - 2026-12-13

### 新增

- 支持通过 `bot streaming <id> on|off` 运行期即时切换流式回复。
- 回合处理期间在渠道消息上添加处理中表情回复，完成后自动移除。

## [0.7.0] - 2026-12-13

### 新增

- 网络切换或链路中断后自动重建渠道长连接。

### 修复

- 上游调用失败时向用户明确提示失败原因。
- 连接建立失败时主动关闭飞书 SDK 内部创建的 WebSocket 实例，避免后台残留重连。
- 发布辅助脚本统一改用 `.js` 扩展名。

## [0.6.0] - 2026-12-11

### 新增

- 定时任务支持卡片投递形式（`delivery: "card"`，状态库迁移版本 8）。

### 修复

- 新建定时任务后立即重新安排调度定时器。
- Agent 型定时任务仅投递最后一次工具调用之后的最终回复。
- 升级结果输出仅报告版本变化。

## [0.5.0] - 2026-12-11

### 新增

- 新增内置定时任务系统，支持 `agent` 与 `command` 两类任务、五段 cron 与一次性时间点、状态库迁移版本 7、内建技能 `pimo-jobs`、CLI `job` 子命令与聊天内 `/job` 管理命令（ADR 0024）。

### 变更

- systemd 用户服务单元重启策略改为 `Restart=always`。

### 修复

- 执行命令型定时任务前自动创建默认工作区目录。

## [0.4.1] - 2026-12-07

### 修复

- CLI 命令实现改为在 `action` 内按需动态载入，缩短冷启动耗时。

## [0.4.0] - 2026-12-07

### 新增

- 命令回复与交互提示支持可配置卡片渲染（`bot.cards`）。

## [0.3.0] - 2026-12-05

### 新增

- 支持将内建斜杠命令同步到飞书应用级原生命令面板（ADR 0023）。
- 扫码接入支持重绑已有 Bot，`reload` 覆盖已有 Bot 定义与凭据。
- `/status` 增加当前会话上下文窗口占用统计。

### 修复

- 修复无模型环境下上下文窗口测试失败的问题。

## [0.2.0] - 2026-12-04

### 新增

- 支持扫码添加 Bot（`bot add`）以及聊天内通过 `/workspace` 切换工作区（ADR 0022）。

## [0.1.1] - 2026-12-04

### 变更

- 调整发布流程并发布维护版本 `0.1.1`。

## [0.1.0] - 2026-12-04

### 新增

- 初始版本发布：建立核心契约、JSON 配置与凭据隔离、Markdown 人格预设加载与 SQLite 状态库（含版本化迁移与故障恢复）。
- 接入 Pi SDK 单进程会话运行时，实现网关入站鉴权、持久去重、串行回合队列与流式投递。
- 内置飞书官方 Node.js SDK 适配器，支持文本、图片、文件、话题线程与卡片交互问答。
- 提供 Unix Socket 控制接口、CLI 管理命令（Bot、人格、会话绑定、主动投递、在线连接/自检、升级迁移）与 systemd 用户服务管理。
- 支持聊天内控制命令（`/help`、`/status`、`/new`、`/stop`、`/steer`、`/compact`、`/preset`、`/model`、`/history`）。
- 配置 GitHub Actions CI 检查与 npm Trusted Publishing（OIDC）自动发布流水线。

### 修复

- 飞书传输错误输出脱敏，避免日志或回执泄露凭据信息。

[未发布]: https://github.com/kerolt/pimo/compare/v1.2.0...HEAD
[1.2.0]: https://github.com/kerolt/pimo/compare/v1.1.0...v1.2.0
[1.1.0]: https://github.com/kerolt/pimo/compare/v1.0.1...v1.1.0
[1.0.1]: https://github.com/kerolt/pimo/compare/v1.0.0...v1.0.1
[1.0.0]: https://github.com/kerolt/pimo/compare/v0.10.0...v1.0.0
[0.10.0]: https://github.com/kerolt/pimo/compare/v0.9.0...v0.10.0
[0.9.0]: https://github.com/kerolt/pimo/compare/v0.8.0...v0.9.0
[0.8.0]: https://github.com/kerolt/pimo/compare/v0.7.0...v0.8.0
[0.7.0]: https://github.com/kerolt/pimo/compare/v0.6.0...v0.7.0
[0.6.0]: https://github.com/kerolt/pimo/compare/v0.5.0...v0.6.0
[0.5.0]: https://github.com/kerolt/pimo/compare/v0.4.1...v0.5.0
[0.4.1]: https://github.com/kerolt/pimo/compare/v0.4.0...v0.4.1
[0.4.0]: https://github.com/kerolt/pimo/compare/v0.3.0...v0.4.0
[0.3.0]: https://github.com/kerolt/pimo/compare/v0.2.0...v0.3.0
[0.2.0]: https://github.com/kerolt/pimo/compare/v0.1.1...v0.2.0
[0.1.1]: https://github.com/kerolt/pimo/compare/v0.1.0...v0.1.1
[0.1.0]: https://github.com/kerolt/pimo/releases/tag/v0.1.0
