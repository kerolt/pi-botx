# 项目改名为 pi-botx

- 状态：已接受
- 日期：2026-12-19

## 背景

项目原先以 `pi-im` 命名，仓库、npm 包、命令、systemd 单元与日志前缀都沿用同一名称。名称需要与新的项目定位一致，同时保留现有用户的数据与配置。

## 决定

1.0.0 采用新名称，并判定为破坏性变更。

| 项目 | 旧名称 | 新名称 |
|---|---|---|
| GitHub 仓库 | `kerolt/pi-im` | `kerolt/pi-botx` |
| npm 包 | `@kerolt/pi-im` | `@kerolt/pi-botx` |
| 命令 | `pi-im` | `pi-botx`，附加别名 `pbx` |
| systemd 用户单元 | `pi-im.service` | `pi-botx.service` |
| 单元归属标记 | `# X-PiIm-Managed=pi-im` | `# X-PiBotx-Managed=pi-botx` |

环境变量 `PI_IM_*`、默认数据目录 `<agentDir>/im`、默认工作区 `$HOME/.pi/im`、控制 Socket 路径与源码标识符保持不变。用户的配置、凭据、人格、状态库、会话与媒体文件继续可用。

旧包 `@kerolt/pi-im` 停留在 0.10.0，不再发布新版本。旧命令 `pi-im upgrade` 仍以 `@kerolt/pi-im@latest` 为安装目标，无法到达 `@kerolt/pi-botx`。

## 迁移

新包提供 `pi-botx migrate` 命令，`pbx migrate` 为同一入口。命令确认后按顺序执行：校验并停止、禁用、移除旧 `pi-im.service`；卸载全局包 `@kerolt/pi-im` 并确认旧命令不存在；复用服务安装逻辑生成、启用并启动 `pi-botx.service`。任一步失败直接以非零退出码结束，不自动回退，重复执行时已完成步骤报告跳过。

`service install`、`start`、`stop`、`restart` 与 `service uninstall` 检测到旧 `pi-im.service` 时直接报错，并提示运行 `pi-botx migrate`。
