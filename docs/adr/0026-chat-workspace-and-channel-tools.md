# 聊天级工作区与渠道工具

- 状态：待审核
- 日期：2026-12-18

## 背景

一个群对应一个项目。项目文件、指令文件与记忆放在同一个工作区目录，群下所有话题共享这个目录；话题是需求沟通的单元，每个话题拥有独立的会话文件。私聊同样使用工作区，私聊没有话题。

现状与这个目标有几处差距：

- `target_workspaces` 按 `targetKey` 保存，键的五段包含话题标识。新话题查不到记录，工作区回到 `bot.workspace`。
- `/new` 与 `session unbind` 同时删除工作区覆盖，工作区设置随会话创建与销毁反复丢失。
- Pi 的压缩摘要与分支摘要都保存于单个会话文件，跨话题没有检索方式，新话题无法了解之前话题里讨论过的内容。
- Pi 在打开会话时读取 `AGENTS.md`，已经缓存的会话看不到新生成的文件。

历史消息与工作区属于核心状态，渠道只负责平台协议。跨话题检索依赖渠道的“话题”概念，而当前只有飞书渠道具备话题能力，以后其他渠道可能需要自己的工具。

## 决定

### 聊天级工作区

新增两个键函数，语义是聊天级键，覆盖群聊与私聊。

- `deliveryChatKey(target)` 的实现为 `deliveryTargetKey({ ...target, threadId: undefined })`，仍然保持五段，话题段为空字符串。
- `chatKeyOfTargetKey(targetKey)` 按 `KEY_SEPARATOR` 分成五段，段数不是五时抛出错误，将第五段替换为空字符串后拼接。

私聊没有话题段，聊天级键与原有 `targetKey` 完全相同，私聊已经写入的覆盖记录继续有效。群聊里各话题得到同一个聊天级键。

状态库迁移版本 9 新建 `chat_workspaces` 表，列为 `chat_key`（主键）、`workspace`、`updated_at`，全部为 `NOT NULL`，表使用 `STRICT`。旧表 `target_workspaces` 中最后一段为空的记录复制到新表，随后删除旧表；最后一段非空的话题级旧记录不保留，这些记录对应的行为已经改变，多个话题的旧覆盖也没有唯一的聊天级归属。复制条件为 `substr(target_key, -1) = char(1)`，`char(1)` 是现有分隔符。

`WorkspaceRepository` 改为按聊天级键读取与写入 `chat_workspaces`，数据类型为 `ChatWorkspace`，方法命名为 `findByChatKey`、`upsert(chatKey, workspace)`、`delete(chatKey)`、`list()`。

读取工作区的顺序只有两级：聊天级记录，然后 `bot.workspace`。

会话绑定、回合队列与定时任务继续按 `targetKey` 存取。同一群下多个话题各自独立排队，可以并行执行回合。

### `/new` 与 `/workspace`

`/new` 只调用 `router.drop(targetKey)`，解除当前话题的会话绑定并释放缓存，聊天级工作区记录保留。卡片文案说明工作区设置保持不变。`session unbind` 同样保留工作区记录，返回摘要中的生效工作区按聊天级键读取。

`/workspace <路径>` 写入聊天级记录，同一群任意话题与私聊都使用这条记录；`/workspace default` 删除聊天级记录，回到 `bot.workspace`。管理员限制保持原样。工作区卡片与 `/status` 按聊天级键查询，来源字段显示“聊天工作区”或“Bot 默认”。清理工作区需要显式执行 `/workspace default`。

### `/init`

命令清单 `core/contracts/commands.ts` 增加一条定义：名称 `/init`，参数写法 `<描述>`，`adminOnly: true`，描述“生成工作区 AGENTS.md”。帮助卡片与飞书原生命令面板读取同一份清单。

`/init` 加入 `IMMEDIATE_COMMANDS`，与 `/workspace` 共用执行路径。非立即命令在回合内部执行，此时 `turns` 表中当前回合状态为 `running`，`busyCard` 里的 `runningTurnId` 会命中当前回合，空闲检查必然拒绝，因此沿用 `/workspace` 空闲检查的命令必须立即执行。

执行步骤：

1. 读取参数文本，为空时返回用法提示。
2. 单独检查 `bot.access.admins`，与工作区命令一致，命令白名单可能允许普通成员调用该命令。
3. 使用 `busyCard` 检查当前话题是否忙碌或队列非空。
4. 按聊天级键取生效工作区，缺少记录时使用 `bot.workspace`。
5. 检查目标目录存在且为目录。
6. 以独占方式创建 `<workspace>/AGENTS.md`，打开标志为 `wx`。文件已存在时返回提示卡片，不追加也不覆盖；其他写入错误向上抛出。
7. 写入成功后释放当前话题的会话句柄，返回成功卡片。

文件内容为一级标题与参数文本，由独立函数生成。`/init` 的单次语义让文件内容与调用顺序无关。

### 会话重新打开

Pi SDK 的 `DefaultResourceLoader.reload()` 在打开会话时读取 `AGENTS.md` 等上下文文件并保存在内存中，系统提示在每次请求时由已加载内容组装，普通消息提交不会再次读取文件；只有 `session.reload()` 会再次调用资源加载器的 `reload()`。已经打开的会话看不到新写入的 `AGENTS.md`。

`SessionRouter` 为每个打开的句柄记录打开条件：cwd，以及工作区根目录 `AGENTS.md` 是否存在、`mtimeMs` 与 `size`。`resolve` 命中缓存后重新计算生效工作区与文件状态，任意一项与记录不同，就释放句柄并使用同一条 `binding.sessionFile` 重新调用 `openSession`。

这个规则同时覆盖工作区切换、`/init` 写入与外部编辑 `AGENTS.md`。同群其他话题在下一条消息时自动重新打开；正在执行的回合继续使用旧句柄直到结束，调度按 `targetKey` 串行，`resolve` 只在新回合开始时执行。`/workspace` 与 `/init` 仍然释放当前话题的句柄，空闲检查保持当前话题范围。

祖先目录中的 `AGENTS.md` 不纳入检查。`AGENTS.md` 随系统提示进入上下文，压缩不参与；跨话题信息由工具按需读取，不常驻上下文；会话内的压缩与分支摘要保持 Pi 原有行为。

### 渠道工具接口

核心在 `src/core/contracts/tools.ts` 定义工具类型与上下文接口：

```ts
export interface SessionMessage {
  readonly role: "user" | "assistant";
  readonly text: string;
  readonly timestamp: number;
}

export interface ChannelToolContext {
  readonly bot: Bot;
  readonly targetKey: string;
  readonly chatKey: string;
  listChatBindings(): SessionBinding[];
  readSessionMessages(sessionFile: string): Promise<SessionMessage[]>;
}

export interface ChannelToolkit {
  createTools(context: ChannelToolContext): ToolDefinition[];
}

export type ChannelToolkitFactory = () => ChannelToolkit;
```

上下文中的两个方法由网关提供实现。`listChatBindings` 基于状态库会话绑定按 `chatKeyOfTargetKey` 过滤；`readSessionMessages` 位于 `src/core/runtime/history.ts`，使用 Pi SDK 的 `SessionManager.open` 与 `getBranch()` 读取当前分支，筛选 `entry.type === "message"` 的条目，只保留 `user` 与 `assistant` 的文本块，跳过 thinking、toolCall、toolResult，同时跳过 `compaction`、`branch_summary`、`custom_message`、`context_edit` 等条目类型。

渠道自行定义工具集合：

```text
src/channel/feishu/tools/
├── index.ts          # createFeishuToolkit
└── topic-history.ts  # 跨话题检索工具
```

`index.ts` 导出 `createFeishuToolkit()`，返回的 `ChannelToolkit` 组合该渠道的全部工具。具体工具各自放入独立文件。不同渠道可以定义不同的工具集合。

注册路径沿用 `src/cli/channels.ts` 的 `ChannelRegistration`：增加 `toolkit` 字段，导出 `defaultChannelToolkits()` 返回按渠道标识索引的映射。`setup.ts` 在打开状态库之后通过 Gateway 新选项 `channelToolkits` 传入。

`SessionRouter` 的 `customTools` 回调签名改为 `(bot: Bot, targetKey: string) => ToolDefinition[]`。Gateway 按 `bot.channel` 查询工具集，构造 `ChannelToolContext` 并调用 `createTools`，结果与核心通用的 `job` 工具合并后传给会话。没有注册工具集的渠道只获得核心工具。任务会话继续传入 `customTools: []`。网关不判断 `capabilities.threads`，是否提供跨话题工具由渠道自己决定。

### 跨话题检索工具

飞书渠道提供的工具名为 `topic_history`。参数为 `query`（可选字符串，最长 256 字符）与 `limit`（可选整数，1 到 30，默认 20）。

范围是同 Bot、同渠道、同租户、同群的会话绑定，按 `chatKey` 相同筛选并排除当前 `targetKey`。读取会话记录使用 `context.readSessionMessages`，按 `SessionManager` 的当前分支读取，废弃分支与摘要条目不会出现。

`query` 非空时对文本做大小写不敏感的包含匹配。每条消息截断到 500 字符，总字符上限为 8000，达到上限后停止并在结尾附一行说明。单个会话文件缺失或无法打开时，在该话题下写一行读取失败提示，其他话题继续返回。

输出按话题分组，话题标签取 `binding.threadId`，未设置时写“主聊天”，每条消息附时间与角色。工具描述与 `promptSnippet` 说明用途、范围与条数上限。

## 影响

- 工作区成为聊天的长期设置，`/new` 只更换会话文件，清理工作区需要显式执行 `/workspace default`。
- 迁移保留私聊与无话题群的已有工作区记录，话题级的旧记录被丢弃。
- 同群所有话题共享工作区与 `AGENTS.md`；修改工作区或生成 `AGENTS.md` 后，其他话题在下一条消息按新条件重新打开同一会话文件，执行中的回合不受影响。
- 群内多个话题可以并行执行回合，队列仍然按话题串行。
- 跨话题检索不常驻上下文，压缩不影响检索内容；会话内的摘要机制保持原样。
- 会话检索限定在同 Bot 同群，不跨群也不跨 Bot。
- 每个渠道的工具集合由该渠道目录决定，核心不需要枚举具体工具；新增渠道或渠道内新增工具时只修改渠道目录与注册表。
- 帮助文本、README 与 `docs/architecture.md` 中关于 `/new` 清除工作区覆盖的描述需要同步更新。
