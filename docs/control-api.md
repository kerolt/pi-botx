# 控制接口与单实例运行

`pimo` 提供本机控制服务，供 CLI 和未来的本地管理模块操作运行中的网关。控制接口与应用服务分离，不开放 TCP 端口。

## Unix Socket 传输

控制服务基于 `node:http` 提供 HTTP/JSON over Unix Domain Socket：

- 默认 Socket 路径为 `<dataDir>/control.sock`。
- 创建后文件权限固定为 `0600`，仅当前操作系统用户可访问。
- 请求和响应均使用 TypeBox Schema 校验。

## 接口列表

所有接口统一使用 `/v1` 前缀：

| 方法 | 路径 | 作用 |
|---|---|---|
| GET | `/v1/status` | 获取网关、渠道、队列、数据库与会话状态 |
| GET | `/v1/bots` | 列出所有机器人 |
| GET | `/v1/bots/:id` | 查看指定机器人配置 |
| GET | `/v1/personas` | 列出所有人格 |
| GET | `/v1/personas/:id` | 查看指定人格 |
| GET | `/v1/sessions` | 列出会话绑定 |
| GET | `/v1/turns/unknown` | 列出状态为 `unknown` 的任务 |
| POST | `/v1/turns/unknown/:id/resolve` | 处理未知任务，请求体为 `retry` 或 `discard` |
| GET | `/v1/jobs` | 列出定时任务，支持按 `botId` 过滤 |
| GET | `/v1/jobs/:id` | 查看任务定义与调度位置 |
| GET | `/v1/jobs/:id/runs` | 查看任务的运行记录 |
| POST | `/v1/jobs` | 创建定时任务 |
| POST | `/v1/jobs/:id` | 修改定时任务 |
| POST | `/v1/jobs/:id/pause` | 暂停定时任务 |
| POST | `/v1/jobs/:id/resume` | 恢复定时任务 |
| POST | `/v1/jobs/:id/run` | 立即执行一次定时任务 |
| POST | `/v1/jobs/:id/remove` | 删除定时任务与运行记录 |
| POST | `/v1/send` | 通过运行中的服务向指定聊天主动发送消息 |
| POST | `/v1/reload` | 重读配置、凭据与人格，合入变更并在必要时重建渠道连接 |

`POST /v1/send`、会话绑定以及 Bot 启停测试等接口的参数与错误码，见 [CLI 命令](./cli.md)。

## 单实例运行

`pimo run` 在读取配置和打开状态库之前，先用 `proper-lockfile` 获取同一 agent directory 的进程锁，再占用控制 Socket：

- 第二个进程在恢复队列和连接渠道之前就会获取锁失败并退出。
- 进程异常退出后，进程锁可在超时后自动回收。
- 停止进程时，先将控制服务置为不可用但继续占用 Socket，等活跃任务、投递、渠道和状态库全部关闭后，才释放 Socket 和进程锁，防止停止期间发生重叠启动。
- 启动清理陈旧端点时先调用 `lstat` 检查：符号链接、普通文件和其他异常情况一律保留，只有确认为 Socket 且连接返回 `ECONNREFUSED` 时才删除。
- 正常关闭时由 Node.js 在关闭服务器时移除 Socket 文件，不做无条件删除。
