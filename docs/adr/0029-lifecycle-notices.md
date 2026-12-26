# PIMO 退出与恢复提示

- 状态：已接受
- 日期：2026-12-26

## 背景

PIMO 作为 systemd 用户服务常驻后台。服务计划停止、升级重启，或因未捕获异常、OOM、外部信号终止时，正在私聊的用户无法得知机器人已离线。服务重新启动并恢复连接后，用户也不知道何时恢复可用，以及刚才属于正常重启还是异常崩溃。

主进程被 `SIGKILL` 或 OOM 终止时没有机会再发消息，额外引入监督进程又会增加部署复杂度，而 systemd 本身提供退出后钩子 `ExecStopPost=`。生命周期提示的时机、目标筛选、文案、开关与防刷屏策略属于核心职责，渠道只负责按平台格式发送，核心层不引用任何具体渠道代码。

本方案只覆盖 systemd 用户服务部署场景，且只向 Bot 与用户的私聊发送提示，不打扰群聊。

## 决定

### 渠道提示契约

在 `src/core/contracts/notice.ts` 定义生命周期提示与发送客户端接口，由 `src/core/contracts/index.ts` 导出：

```ts
export interface LifecycleNotice {
  kind: "exit" | "start";
  reason: string;
  occurredAt: string;
  title: string;
  lines: string[];
}

export interface ChannelNoticeClient {
  send(target: DeliveryTarget, notice: LifecycleNotice): Promise<DeliveryReceipt>;
  close?(): Promise<void>;
}
```

`ChannelAdapterFactory` 增加可选方法 `createNoticeClient?(bot, credentials): ChannelNoticeClient`，延续 `probe?`、`syncCommands?` 的可选能力约定。客户端只依赖 Bot 配置与凭据，不建立接收长连接；渠道未实现该方法时，核心跳过并记录。静态渠道注册表与 `ChannelManager` 不增加渠道分支。投递回执沿用 ADR 0012 的 `DeliveryReceipt`，结果未知时不自动重发。

飞书渠道工厂实现 `createNoticeClient`，直接通过飞书 HTTP 接口发送（不建 WebSocket，单次尝试不重试），并在 `close()` 中释放 SDK 内部资源以确保短生命周期进程立即退出。渲染尊重 `bot.cards` 开关：启用卡片时按事件语义配色发送卡片 2.0，关闭时发送纯文本 Markdown。

### 触发机制与退出判定

systemd 单元增加 `ExecStopPost=-<node> <cli> notify-exit`。前缀 `-` 让 systemd 忽略钩子异常退出码，不阻塞停止与重启。

`pimo notify-exit` 作为独立短生命周期命令懒加载运行，不导入 Pi SDK。退出类型结合 systemd 注入的 `SERVICE_RESULT`、`EXIT_CODE`、`EXIT_STATUS`、`INVOCATION_ID` 与优雅停止标记文件 `<dataDir>/graceful-stop.json` 判定：

- `pimo run` 启动获取运行锁后先清理残留标记；收到 `SIGINT`/`SIGTERM` 并完成 `runtime.stop()` 后，原子写入包含 `INVOCATION_ID` 的标记文件再以 0 退出。
- `notify-exit` 读取并删除标记文件。仅当 `SERVICE_RESULT=success`、`EXIT_STATUS=0` 且标记文件的 `INVOCATION_ID` 匹配时判为正常停止（`graceful_stop`）。
- 其余情况一律判为异常退出，按 `SERVICE_RESULT` 细分为 `oom_kill`、`stop_timeout`、`signal`、`crash` 与 `unexpected_exit`。

主进程在渠道连接完成、调度恢复与控制服务就绪后，调用同一套核心生命周期通知服务发送启动提示，正文结合状态库中最近一条退出事件说明属于正常重启还是异常退出后恢复。启动提示按尽力而为执行，失败只记日志与状态库，不导致主进程退出。

### 私聊目标筛选

通知目标固定从状态库自动发现，不提供手动目标列表配置，且只包含与 Bot 交互过的用户私聊（`conversation.type === "direct"`），排除群聊与群话题。

由于 `session_bindings` 不区分会话类型且会被 `/new` 删除，改以 `inbound_events` 作为私聊发现来源：入站受理时记录 `conversation_type`，目标解析时查询 `conversation_type = 'direct'` 的去重目标，并过滤掉已停用、渠道不匹配或缺少凭据的 Bot。

### 状态持久化与防刷屏

状态库迁移版本 10（接续版本 9）包含两项变更：

- 为 `inbound_events` 增加 `conversation_type` 列，并从历史 `turns.payload_json` 与 `interactions.conversation_type` 回填已有记录。
- 新增 `lifecycle_events` 与 `lifecycle_notice_deliveries` 两张表，记录每次退出与启动事件的原因、决策结果及逐目标投递回执。写入时裁剪历史，只保留最近 200 条事件。即使开关关闭或无目标也记录事件，保证关闭退出提示时，启动提示仍能识别上一次退出原因。

`pimo.service` 使用 `Restart=always` 与 `RestartSec=5`，启动崩溃循环不会触发 systemd 默认的 10 秒限流。核心服务执行三条防刷屏规则：

1. **实例幂等**：相同 `(invocation_id, kind)` 已记录时跳过。
2. **离线态去重**：处理 `exit` 时，若最近一条事件已经是 `exit`（中间从未恢复上线），抑制重复发送。
3. **异常冷却**：异常退出与异常恢复在 `cooldownSeconds`（默认 300 秒）内不重复通知，避免高频震荡刷屏；正常的 `graceful_stop` 及其后的 `start` 不受此限制，保证手工重启始终有反馈。

单次发送设置 5 秒超时、单轮通知设置 15 秒总超时，结束后在 `finally` 中调用 `client.close?.()`。

### 配置与可观测性

`RuntimeConfigSchema` 新增可选节点 `lifecycle`（`CONFIG_SCHEMA_VERSION` 保持 1）：

```json
{
  "runtime": {
    "lifecycle": {
      "notifyOnExit": true,
      "notifyOnStart": true,
      "cooldownSeconds": 300
    }
  }
}
```

省略该节点时，`notifyOnExit` 与 `notifyOnStart` 均为 `true`。`notify-exit` 每次运行读取配置文件，开关修改对下一次退出直接生效；主进程在 `reloadRuntime` 时同步刷新 `runtime.lifecycle` 快照。

`pimo status` 与 `pimo doctor` 输出当前生效的开关值、最近生命周期事件及各渠道是否支持提示能力。`pimo doctor` 在检测到已安装受管 `pimo.service` 且开启退出提示时，额外检查单元是否包含 `ExecStopPost=`，缺失时提示重新运行 `pimo service install`。

## 影响

- 退出提示只覆盖 systemd 用户服务场景；前台直接运行 `pimo run` 不会触发 `ExecStopPost`，本地调试如需关闭启动提示可将 `notifyOnStart` 设为 `false`。
- 提示默认只发往已有私聊记录的用户，不向任何群聊发消息；全新部署在用户首次私聊前不会发送提示。
- 已有部署升级后需重新执行一次 `pimo service install` 写入 `ExecStopPost=`，`pimo upgrade` 保持现有行为，由 `pimo doctor` 提示单元过期。
- 状态库升级到迁移版本 10，旧版本程序无法打开迁移后的数据库；配置文件向后兼容，现有实例升级后默认开启两类提示。
- 宿主机突然断电导致 systemd 来不及执行 `ExecStopPost` 时会缺失该次退出提示，机器重启恢复后仍会发出启动提示。
- 后续新增渠道只需在工厂实现 `createNoticeClient`，核心服务与渠道管理层无需改动。
