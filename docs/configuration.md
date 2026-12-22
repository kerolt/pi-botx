# 配置、凭据与人格

`pimo` 使用本地文件保存静态配置、凭据和人格定义，运行状态由 SQLite 状态库维护。

## 目录与环境变量

`pimo` 区分 Pi 共享目录和自身数据目录：

| 用途 | 环境变量 | CLI 参数 | 默认值 |
|---|---|---|---|
| Pi 共享目录（`agentDir`） | `PI_CODING_AGENT_DIR` | `--agent-dir` | `~/.pi/agent` |
| `pimo` 数据目录（`dataDir`） | `PI_IM_DATA_DIR` | `--data-dir` | `<agentDir>/im` |
| Bot 默认工作区 | `PI_IM_WORKSPACE` | 无 | `$HOME/.pi/im` |

数据目录下的配置文件如下：

| 数据 | 路径 |
|---|---|
| 普通配置 | `<dataDir>/config.json` |
| 机器人凭据 | `<dataDir>/credentials.json`（权限 `0600`） |
| 人格文件 | `<dataDir>/personas/*.md` |

## 普通配置

`config.json` 是 Bot 定义的唯一权威来源，CLI 不接收 Bot 定义文件。需要批量修改模型、工作区、访问策略等字段时，直接编辑 `config.json`，再调用 `POST /v1/reload` 或重启服务。

主要顶层字段如下：

- `schemaVersion`：配置版本，当前为 `1`。
- `runtime.maxConcurrentTurns`：全局并发回合数，范围 1～64，默认 4。
- `runtime.extensions`：全局加载的 Pi 扩展清单，规则见 [ADR 0025](./adr/0025-extension-selection.md)。
- `runtime.jobs`：定时任务运行配置（默认时区、并发上限等）。
- `bots`：Bot 配置数组。

加载配置时会校验 JSON 语法、Schema 和重复的 Bot ID，任一项失败都抛出 `ConfigError`。

Bot 配置中的 `cards` 字段控制是否使用卡片交互：

- 省略或设为 `true`：渠道支持卡片时，命令回复、交互提问和流式输出使用卡片；渠道不支持卡片时，按渠道能力发送文本回复。
- 设为 `false`：即使渠道支持卡片，也全部发送纯 Markdown 文本，同时关闭流式输出。

可通过 `pimo bot show <id>` 查看当前的 `cards` 取值。

### 配置版本迁移

加载配置时按 `schemaVersion` 执行版本迁移：

- 缺失 `schemaVersion` 视为 `0`。
- 低于当前版本时，先在同一 `im` 目录写入 `config.json.bak-<ISO8601>` 备份（权限 `0600`），再在配置锁内依次执行迁移并原子回写。
- 高于当前版本时直接报错，同时给出配置文件版本与程序支持版本。
- 迁移失败时保留原文件不变，不保留本次备份和临时文件。
- 已是当前版本时不创建备份；首次运行且无配置文件时返回默认配置。

`pimo doctor` 会报告当前配置版本及是否发生过迁移。

## 凭据管理

`credentials.json` 按凭据引用名分组保存敏感信息，Bot 配置只引用凭据名，不直接存放密钥。

字段值支持两种写法：

- 字面值字符串。
- `{ "env": "NAME" }` 形式的环境变量引用。

读取与写入规则如下：

- 文件权限不是 `0600` 时拒绝读取。
- 引用的环境变量缺失或为空时直接报错。
- 写入时先落到同目录临时文件并设为 `0600`，再通过 `rename` 原子替换目标文件。
- 凭据不写入状态库、普通配置或日志，也不会出现在进程列表中。

## 人格文件

人格文件位于 `<dataDir>/personas/*.md`，使用 Markdown Frontmatter 格式，由 `gray-matter` 解析：

```markdown
---
id: support-engineer
name: 支持工程师
description: 回答构建问题
---
你是负责构建问题的支持工程师。
```

校验与加载规则如下：

- Frontmatter 包含必填的 `id`、`name` 和可选的 `description`，正文作为人格系统提示。
- 文件名必须与 `id` 一致，正文不能为空。
- 通过 `pimo persona create --file <md>` 或 `pimo persona update <id> --file <md>` 导入时，输入文件可使用任意文件名，写入持久目录时统一按校验后的 `id` 命名；`update` 要求 Frontmatter 中的 `id` 与目标一致。
- 存在重复 ID 或任一文件解析失败时，整体加载报错。
- 人格目录不存在时返回空集合。
- 仍被 Bot 引用的人格不能删除。

## 写入安全与生效时机

- 空目录可以直接完成首次配置。
- CLI 写入配置和人格前先校验内容，再通过同目录临时文件原子替换目标。
- 多个 CLI 进程通过配置锁串行写入；进程异常退出后，锁可在过期时回收。
- 持久配置修改在下一次 `pimo run` 时生效；运行中的服务可调用 `POST /v1/reload` 立即合入新 Bot、新人格和配置改动，渠道定义或凭据变化时自动重建连接。
- `runtime.extensions` 和 `bots[].extensions` 只在启动时解析一次，修改后需要重启 `pimo` 才能生效。
- 删除 Bot 只移除配置项，保留对应的凭据和历史会话。
- `bot list/show` 和 `persona list/show` 优先通过 Unix Socket 查询运行中的服务，控制服务未运行时才读取磁盘配置，支持启动前离线核验。
