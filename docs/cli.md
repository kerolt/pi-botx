# CLI 命令

除 `migrate` 外，所有命令支持 `--json`。JSON 模式输出结构化结果，错误写入标准错误并返回非零退出码。

## 服务

| 命令 | 作用 |
|---|---|
| `pimo run` | 前台运行网关，供 systemd 和调试使用 |
| `pimo start` | 启动已安装的 systemd 用户服务 |
| `pimo stop` | 停止 systemd 用户服务 |
| `pimo restart` | 重启 systemd 用户服务 |
| `pimo status` | 查看进程、渠道、队列和会话状态 |
| `pimo logs` | 查看 journald 中的最近日志 |
| `pimo doctor` | 检查配置、凭据、权限、数据库和渠道连接 |
| `pimo service install` | 生成、启用并启动 systemd 用户服务 |
| `pimo service uninstall` | 交互确认后停止并移除服务，可选择删除数据 |
| `pimo service status` | 查看 systemd 服务状态 |
| `pimo migrate` | 从旧版 `pi-im` 迁移到 `pimo` |
| `pimo upgrade` | 通过 npm 升级到最新稳定版并自动重启服务 |

`start`、`stop` 和 `restart` 只操作已安装的服务。服务不存在时直接报告错误。

### 升级

`pimo upgrade` 读取本包版本后执行 `npm install --global @kerolt/pimo@latest`，安装成功后读取全局安装目录中的实际版本；如果 systemd 用户服务已安装就自动重启，未安装则跳过并说明。npm 非零退出码直接以非零退出码结束、输出 npm 的标准错误且不重启；重启失败同样非零退出，并说明服务已升级但重启失败。包名由包自身 `package.json` 的 `name` 字段决定，命令名始终是 `pimo`。

`--dry-run` 只输出将要执行的 npm 命令与是否会重启，不执行安装、不联网、不重启。`--json` 时标准输出只写结果对象，npm 的实时输出写标准错误。升级不直接改数据库或配置：配置与状态库的迁移会在下次启动时自动完成。

### 从 pi-im 迁移

旧包 `@kerolt/pi-im` 保持 0.10.0，`pi-im upgrade` 无法到达新包。新包提供 `pimo migrate`。命令只支持交互运行，确认提示写标准错误，确认后按顺序执行：

1. 检查旧单元 `pi-im.service`：读取管理器加载的单元路径并校验它是带 `X-PiIm-Managed=pi-im` 标记的普通文件；加载不存在时检查用户单元目录下的同名文件。符号链接、缺失标记或 agent directory 不一致时直接报错，不做任何改动。存在时停止、禁用并删除单元，再执行 `daemon-reload`。
2. 检查全局包 `@kerolt/pi-im`：已安装时执行 `npm uninstall --global @kerolt/pi-im`，然后确认包已卸载且 PATH 中没有 `pi-im` 命令；未安装时跳过。
3. 检查并安装 `pimo.service`：复用 `service install` 的校验与生成逻辑，带本项目新标记的单元允许覆盖，不带标记或为符号链接时拒绝。生成单元后启用并启动服务。

每一步完成后才进入下一步，任一步失败直接以非零退出码结束，不自动回退，重复执行时已完成步骤报告跳过。命令不修改配置、不删除数据目录、不改变环境变量名称，输出旧单元与旧包的处理结果、新单元路径、服务状态与保留的数据目录。用户取消确认时输出“已取消迁移”且不产生副作用。

### 配置版本迁移

加载配置时按 `schemaVersion` 处理：缺失视为 0；低于当前版本时先在同一个 `im` 目录写入 `config.json.bak-<ISO8601>`（权限 `0600`），再在配置锁内执行迁移函数链、校验并以原子写入回写，返回新配置与迁移报告；版本高于当前版本时直接报错并说明两个版本；迁移函数抛错或结果不合法时报错包含原版本、目标版本与原因，原文件不变且不保留本次备份与临时文件。已是当前版本时不创建备份，首次运行没有配置文件时返回默认配置。`pimo doctor` 的配置检查会报告当前版本与是否发生过迁移。

服务在用户登录后自动启动，不启用 linger。`service uninstall` 只支持交互式运行，并在删除数据前要求确认。非交互环境直接失败。

### 单元生成与归属

`service install` 将单元写入用户配置目录（`$XDG_CONFIG_HOME/systemd/user`，默认 `~/.config/systemd/user`）的 `pimo.service`。单元内容包括当前用户主目录、实际选中的 agent directory、解析后的 Node.js 与 CLI 入口绝对路径、`Restart=always`、`RestartSec=5`、`NoNewPrivileges=true` 与 `WantedBy=default.target`；路径按 systemd 路径转义（空格、`%`），命令与 Environment 按各自规则转义，含控制字符的值直接拒绝。写完后依次执行 `daemon-reload`、`enable`、`start`。

单元带注释形式的归属标记 `# X-Pimo-Managed=pimo`。安装前读取管理器实际选中的 `FragmentPath`：目标文件缺少标记、或同名单元已从其他路径加载时拒绝覆盖；符号链接一律拒绝。`start`、`stop`、`restart` 与 `uninstall` 只操作 `FragmentPath` 指向的、带标记的普通单元文件。用户单元目录存在旧 `pi-im.service` 时，`service install`、`start`、`stop`、`restart` 与 `service uninstall` 直接报错并提示运行 `pimo migrate`。安装与卸载都不修改 linger，也不自动提权。

`service status` 解析 `systemctl --user show` 的稳定字段，报告管理器实际使用的单元路径与归属判定，输出 `not_installed`、`running`、`stopped`、`activating`、`deactivating` 或 `failed`。`logs` 通过 `journalctl --user` 读取当前单元最近记录，`--lines` 控制数量；`journalctl` 非零退出码作为错误报告。

`service uninstall` 非交互时在任何副作用前退出；交互模式先停止、禁用并删除单元，再询问是否删除选中服务所属的 `im` 数据目录，默认保留。确认提示写标准错误，JSON 结果只写标准输出。删除前校验单元声明的 agent directory 与当前选择一致，确认后删除整个 `im` 目录（包括 pimo 的会话与凭据），不会影响目录之外的共享 Pi 配置。

## 交互请求

Pi 扩展的 `ctx.ui.select`、`ctx.ui.confirm` 与 `ctx.ui.input` 会转成聊天提问并写入状态库 `interactions` 表，默认十分钟有效，扩展传 `timeout` 时以该值为准。

- 形态：飞书支持 `confirm`、`select`、`text`，投递层按能力发交互卡片（`update_multi` 为 true）；渠道能力 `cards` 为假或 Bot 配置 `cards: false` 时发纯文本提问，两者互斥。
- 按钮：`confirm` 为“是”“否”两个按钮（可用 `approveLabel` / `rejectLabel` 覆盖），单选 `select` 每个选项一个按钮，正文只保留提问与提示；按钮值携带请求 ID 与回答；多选与 `text` 没有按钮，正文列出选项或输入要求，由用户回复文字。
- 卡片回调：`cardAction` 事件转成 `InteractionAnswer`，网关校验请求仍等待、回答内容合法、操作者符合访问策略（不要求 @机器人），通过后写库为 `answered` 并结算扩展，再把结果卡片包在回调响应的 `card.type = raw` 里带回，客户端直接替换原卡片，结果卡片先回显提问正文再显示回答摘要或拒绝原因；在回调处理中调 `message.patch` 会被回调响应覆盖，因此不使用。
- 文字回答：下一条非命令消息，需遵守发送者与群白名单但不要求 @机器人；机器人消息仍拒绝。`confirm` 接受 是/确认/yes/y 与 否/取消/no/n；`select` 接受序号或选项 ID，多选支持逗号、顿号与空格；`text` 取全文并按 `maxLength` 校验。解析成功先写库再结算扩展并回复简短确认；解析失败只回用法提示，请求继续等待，且该句文本不会交给模型。
- 拒绝与重复：非白名单操作者、选项不属于请求、单选多值、文本超长、类型不匹配都只拒绝不结算；重复点击与过期后点击返回已处理，不二次结算。回答事件与普通消息共用持久去重，重复事件返回 `duplicate`。
- 到期写为 `expired` 并按取消结算（扩展侧拿到 `undefined` 或 `false`，聊天里收到过期提示）；会话释放或网关停止写为 `cancelled`；重启时遗留 `pending` 一律标记 `cancelled`。同一目标键的新请求会先把旧请求取消。

## 聊天控制命令

聊天中提供 `/help`、`/status`、`/new`、`/stop`、`/steer`、`/compact`、`/preset`（别名 `/persona`）、`/model`、`/workspace`、`/init`、`/job` 与 `/history`。命令由网关分发，不调用模型；未识别的斜杠文本由网关拦截，不会交给 Pi 扩展当终端命令执行。

命令处理函数返回平台无关的 `StructuredReply`，网关事件携带该结构，投递层按渠道能力的 `cards` 字段调用 `renderCardBlock` 或 `renderTextBlock` 生成同层的卡片块或文本块。文本块格式由渠道的 `markdown` 能力决定为 `markdown` 或 `plain`，结构化回复以单条消息发送，不创建流。定时任务的 `delivery` 字段继续使用显式的 `markdown` 或 `card` 选择。

- 访问策略同普通消息：群聊命令必须由渠道确认的 @机器人 或直接回复触发（`InboundTrigger.via`），命令标签本身不算 @；命令白名单在分发时校验，未授权与未知命令会得到提示。满足触发条件后，命令由网关执行，不进入模型。命令别名与规范名都可以写进白名单。
- `/help`、`/status`、`/new`、`/compact`、`/preset`、`/model`、`/history` 作为普通回合排队，排在已有任务边界；`/new` 在忙碌或队列非空时拒绝。
- `/stop`、`/steer`、`/workspace` 与 `/init` 不排队，直接作用于当前会话；`/stop` 不清除排队消息，`/steer` 在空闲时提示直接发送。
- 命令事件与普通消息共用持久去重；回复失败不重放控制副作用。

`/status` 输出 Bot、人格、会话、状态、模型、上下文窗口与工作区。上下文窗口取会话当前的 `getContextUsage()`：尚未产生模型响应时显示“待统计 / 窗口大小”，会话未加载时显示“未加载”。

`/preset` 不带参数返回当前默认人格与可用人格列表，当前项带标记；`/preset <id>` 仅 `access.admins` 中的发送者可用。切换时先在数据目录锁内读取 `config.json`、替换 `personaId`、校验并原子写入，写盘成功后才更新内存中的 Bot。人格不存在、与当前默认相同时只提示不写文件；配置文件缺失或其中没有该 Bot 时命令失败，提示用 `pimo service restart` 重启服务。新会话使用新人格，已绑定的会话沿用创建时的快照，`/new` 后生效。

`/model` 不带参数返回当前会话模型、Bot 默认模型与按 provider 分组的可用模型（每个 provider 最多 10 个，超出注明剩余数量；无可用模型时提示检查 Pi 的 `auth.json` 与 `models.json`）。`/model <provider>/<id>` 仅管理员可执行，格式错误只返回用法，模型未注册时返回不可用并附建议，与当前默认相同时不写文件；`/model default` 清除 `bot.model`。切换与 `/preset` 共用同一把数据目录锁与原子写入，先写配置文件再更新内存中的 Bot，新会话生效，当前会话需 `/new` 才切换。

`/workspace` 不带参数显示当前聊天工作区、Bot 默认路径与用法。工作区按聊天保存，同一群的所有话题与私聊共享同一个工作区设置。`/workspace <绝对路径或 ~/路径>` 仅 `access.admins` 可用，路径必须存在且是目录、长度不超过 4096，写入后释放当前话题的会话缓存，下一条消息在原会话文件上按新目录打开；`/workspace default` 将当前聊天的工作区设置为 Bot 默认工作区（生效路径为 `bot.workspace`，数据库删除该聊天的聊天级记录）。会话忙碌或队列非空时拒绝切换；`/new` 与 `session unbind` 保留聊天级工作区设置，切回默认值需要显式执行 `/workspace default`。

`/init <描述>` 仅 `access.admins` 可用，会话忙碌或队列非空时拒绝。它在当前聊天工作区以独占方式创建 `AGENTS.md`，内容包含一级标题与描述文本；文件已存在时返回提示且不追加、不覆盖，其他写入错误向上抛出。写入成功后释放当前话题的会话句柄，下一条消息按新的系统提示重新打开同一会话文件。工作区切换、`/init` 写入与外部修改 `AGENTS.md` 都会在下一个回合开始时触发重新打开；正在执行的回合继续使用旧句柄，祖先目录中的 `AGENTS.md` 不纳入检查。

`/history` 显示当前会话最近 10 条消息，`/history <n>` 显示最近 n 条（1 到 30 的整数，越界或非整数只提示用法）。每条包含角色（用户、助手、工具）与本地时间 `HH:MM`；内容超过 200 字时截断并标注“已截断”，工具结果只显示工具名，不输出参数与结果内容；思考等级、模型变更等非消息记录不会出现，分支按当前分支读取。没有已绑定会话时提示发送消息会自动创建，命令不创建会话，也不调用模型。会话文件损坏等读取失败会让回合失败并输出原因。

### 客户端命令面板

命令清单定义在 `src/core/contracts/commands.ts` 的 `COMMAND_SPECS`，`/help` 的文本与飞书客户端输入 `/` 时的面板都从它渲染。面板条目是应用级的，同一飞书应用下的所有聊天共用一份。

渠道适配器在连接成功后把清单对账到 `/open-apis/application/v7/app_slash_commands`：缺少的创建，描述不同的更新，平台上有而清单没有的删除。`start()` 与运行期 `connect()` 都会触发，扫码新增 Bot 经 `POST /v1/reload` 连接时同样生效。面板提交的命令名不带前导斜杠。

面板同步失败不影响消息收发，手打命令照旧执行；结果只写入渠道状态：成功时为 `commands`（新增、更新、删除与失败名单），失败时为 `commandPanelError`。`pimo status` 每个渠道多一行面板结果，`pimo bot connect` 成功输出后追加一行“命令面板：新增 N 条……”。

面板需要应用的 `application:app_slash_command:read` 与 `application:app_slash_command:write` 权限。扫码添加应用时确认页会预填这两项，选择已有应用时同样展示补齐差异；没有走扫码入口的应用由用户自行在开发者后台添加，没有权限时面板同步失败只写入 `commandPanelError`。

飞书客户端对面板有本地缓存，写入后约 3 到 5 分钟才可见，重启客户端立即生效。

## Bot

| 命令 | 作用 |
|---|---|
| `pimo bot list` | 列出机器人 |
| `pimo bot show <id>` | 查看机器人配置 |
| `pimo bot add` | 扫码添加机器人；同一应用再次扫码时改写已绑定 Bot 的凭据 |
| `pimo bot remove <id>` | 移除机器人 |
| `pimo bot connect <id>` | 运行期连接该 Bot 的渠道 |
| `pimo bot disconnect <id>` | 运行期断开该 Bot 的渠道 |
| `pimo bot test <id>` | 用真实凭据与网络检查连接 |

Bot 配置包含渠道、凭据引用、默认 PersonaPreset、模型、工作区、访问策略和忙碌策略。

`bot connect / disconnect / test` 都只通过控制服务执行，控制服务未运行时直接报错并提示先启动服务。

`connect` 在已连接时返回当前状态，不重复创建适配器；`disconnect` 在未连接时幂等返回未连接状态，不应影响其他 Bot。两者返回 `{ botId, state, detail?, commands?, commandPanelError?, updatedAt }`，`/v1/status` 与 `pimo status` 的渠道列表随连接状态变化。`connect` 成功后面板同步结果随响应返回，`--json` 输出同一对象。

错误分类：Bot 不存在 404；Bot 停用、渠道工厂未注册、缺少凭据 409；平台调用失败 502。`bot test` 使用最小权限接口（读取机器人自身信息）做一次真实调用，成功返回 `{ ok: true, detail }`；失败作为 502 返回平台错误码与说明，CLI 退出码非零。

运行期连接不修改 `config.json`：重启后回到启动时的启用状态；需要永久变更时直接编辑 `config.json` 再重载。

## PersonaPreset

| 命令 | 作用 |
|---|---|
| `pimo persona list` | 列出人格 |
| `pimo persona show <id>` | 查看人格 |
| `pimo persona create` | 创建人格 |
| `pimo persona update <id>` | 修改人格 |
| `pimo persona remove <id>` | 删除人格 |

`persona` 是 CLI 名称，聊天命令使用 `/preset` 和 `/persona` 两个别名。

## Session

| 命令 | 作用 |
|---|---|
| `pimo session list` | 列出聊天会话绑定 |
| `pimo session show <id>` | 查看会话和绑定详情 |
| `pimo session bind` | 把聊天绑定到已有 Pi Session |
| `pimo session unbind` | 解除聊天绑定 |

`pimo session bind --bot <id> --chat <chatId> [--thread <threadId>] [--tenant <tenantOrDomain>] --session <path>` 把一个聊天绑定到已有的 Pi 会话文件；`pimo session unbind` 用同样的目标参数解除绑定。两者都支持 `--json`，且只通过控制服务执行，控制服务未运行时直接报错并提示先启动服务。

校验顺序：Bot 不存在 404、Bot 停用 409；会话文件必须是绝对路径、存在的普通可读文件，且首行是 `type` 为 `session` 的 JSON 记录，否则 400 并附路径；目标已有不同会话文件 409；会话文件已被其他聊天绑定 409。目标已有相同文件的绑定时视为幂等成功，不新增记录。`tenantOrDomain` 缺省时按 botId、chatId 与可选 threadId 从现有绑定推导，找不到或多个取值时 400，要求显式传入。

绑定写入前读取 Bot 当前默认人格，把 `personaId`、系统提示快照与完整人格定义写入绑定记录，规则与新建会话一致；已有会话的绑定保持不变。写入与状态库操作在同一事务内完成，失败不留半成品。绑定或解绑成功后，运行中的进程会释放该目标键已缓存的会话句柄（不删除其他目标的缓存），该聊天的下一条消息按新绑定重新打开会话；解绑后绑定不存在返回 404。同一个会话文件不能同时被两个聊天绑定，避免两个聊天同时推进同一个会话。

## 定时任务

| 命令 | 作用 |
|---|---|
| `pimo job list [--bot <id>]` | 列出定时任务 |
| `pimo job show <id>` | 查看任务定义与调度位置 |
| `pimo job add` | 创建任务，需要 `--bot`、`--chat`、`--title`、`--expression`，内容用 `--prompt-file` 或 `--command` 提供 |
| `pimo job update <id>` | 修改标题、内容、模型、日程、时区、补跑窗口或投递形式 |
| `pimo job remove <id>` | 删除任务与运行记录 |
| `pimo job pause <id>` | 暂停任务 |
| `pimo job resume <id>` | 恢复任务并按当前时间重算下次执行 |
| `pimo job run <id>` | 立即执行一次，不改变下次执行时间 |
| `pimo job history <id>` | 查看最近运行记录与任务会话文件 |

`add` 与 `update` 的 `--expression` 接受五段 cron 或带时区标记的 ISO 时间点；`--timezone` 省略时使用 `runtime.jobs.defaultTimezone`。`--thread` 指定话题，`--tenant` 省略时按已有会话绑定推导。`--delivery` 取 `markdown`（默认）或 `card`；`card` 把结果发成渠道卡片，首个 Markdown 标题行做卡片标题，其余正文按段落切开，渠道不支持卡片时本次运行判为失败。命令通过控制服务执行，控制服务未运行时直接报错。

任务运行不创建聊天回合与会话绑定：`agent` 任务在 `<dataDir>/sessions/jobs/<jobId>/` 下打开临时会话，`command` 任务用 `/bin/sh -c` 执行并以标准输出作为结果。结果整条发送到任务记录中的聊天与线程；发送结果未知时运行记录写为 `unknown` 并停止自动重发。执行失败向目标聊天发送包含任务标题与错误的提示，连续失败五次自动暂停。

## 管理命令的输入与生效时机

只有 PersonaPreset 的写命令使用文件输入：

| 命令 | 输入 |
|---|---|
| `pimo persona create --file <md>` | Markdown Frontmatter |
| `pimo persona update <id> --file <md>` | Markdown Frontmatter，ID 必须与目标一致 |

Bot 的完整定义只存在于 `config.json`，CLI 不接收 Bot 定义文件与凭据文件。模型、工作区、访问策略这类字段由 agent 直接编辑 `config.json`，再调用 `POST /v1/reload` 应用。

配置和人格以原子替换方式写入，同一数据目录的写命令通过配置锁串行执行。进程异常退出后，配置锁可在过期时回收。空目录可以直接完成首次配置。扫码添加与重绑会写入新凭据值，并调用 `POST /v1/reload` 让运行中的服务立即加载；写入后凭据文件保持 `0600`。

写命令修改持久配置，由下一次 `pimo run` 加载生效；`POST /v1/reload` 立即合入新 Bot、新人格与配置改动，渠道定义或凭据变化时重建连接。`list` 与 `show` 优先查询运行中的控制服务，仅当控制服务未运行时读取磁盘配置，因此可以在启动前完成首次配置与核验。

## 主动投递

| 命令 | 作用 |
|---|---|
| `pimo send` | 通过运行中的服务向指定聊天主动发送消息 |

参数：`--bot <id>` 与 `--chat <chatId>` 必填；`--thread <threadId>`、`--tenant <tenantOrDomain>` 可选；`--text <text>` 与 `--text-file <path>` 二选一，也可以都不给而只发附件；`--image <path>` 与 `--file <path>` 可重复；`--json` 输出 `messageId` 与目标字段。

命令只通过控制服务的 `POST /v1/send` 执行，不读磁盘配置，也不在 CLI 进程里创建渠道连接；控制服务未运行时直接报错并提示先启动服务。同时给出 `--text` 与 `--text-file`、没有任何内容、附件超过 10 个都在 CLI 侧直接拒绝，不发请求。

接口请求体：`botId`、`chatId` 必填，`threadId`、`tenantOrDomain` 可选，`text` 上限 30000 字符，`attachments` 最多 10 个且 `path` 必须是绝对路径；`text` 与 `attachments` 至少提供一个。响应为 `{ messageId, target }`。

`tenantOrDomain` 缺省时从会话绑定推导：按 `botId`、`chatId` 与可选 `threadId` 查找绑定，只接受唯一的取值，找不到或存在多个取值时要求显式传入；绑定渠道与 Bot 渠道不一致时直接拒绝。

失败分类：Bot 不存在为 404；Bot 停用或渠道未连接为 409；请求体不合法、绑定推导失败、附件不可读、渠道能力不支持话题/图片/文件为 400；渠道返回失败或结果未知为 502。主动投递不创建 Turn，也不写投递回执。

## Bot onboarding 与工作区

`pimo bot add` 进入渠道 onboarding。当前注册表提供 `feishu`，终端展示二维码和注册链接，扫码后由官方 SDK 的确认页创建新应用或选择已有应用，返回所选应用的 `appId`、`appSecret` 与扫码用户 `open_id`。选择已有应用时，确认页展示本次 `addons` 带来的权限、事件与回调差异，由用户重新授权。扫码用户会写入 `admins` 和 `directUsers`。

选中的应用已经绑定过 Bot 时，凭据里的 `appId` 与扫码结果一致，`bot add` 走重绑：把新凭据写到那个 Bot 的凭据引用上，把扫码人补进白名单，然后用 `POST /v1/reload` 重建连接。没有匹配的 Bot 时才进入新建流程。

新建走终端交互：`--channel` 选择渠道，`--bot-id`、`--name`、`--persona` 跳过对应的提问，`--workspace` 覆盖默认工作区。新 Bot 默认工作区为 `PI_IM_WORKSPACE`、`$HOME/.pi/im`，运行期工作区覆盖由聊天命令 `/workspace` 写入状态库。

共享 Pi 目录继续由 `PI_CODING_AGENT_DIR` 和 `--agent-dir` 控制。pimo 数据目录由 `PI_IM_DATA_DIR` 和全局 `--data-dir` 控制，默认是 `<agentDir>/im`。服务安装和卸载要求使用默认数据目录。

`POST /v1/reload` 会读取配置、凭据和人格目录，合入新 Bot、新人格与配置改动；已存在 Bot 的定义被替换，渠道定义或凭据变化时重建连接，失败会写入响应结果。`/workspace`、`/new` 和 `session unbind` 会管理聊天工作区覆盖。会话列表和状态输出包含当前工作区。
