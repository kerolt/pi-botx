# 按 Bot 选择 Pi 扩展

- 状态：已接受
- 日期：2026-12-14

## 背景

`pi-im` 与普通 `pi` 共享 agent directory 中的扩展。部分扩展只服务终端界面，例如状态栏、快捷键、主题预览与终端渲染。它们注册的工具、hooks 与命令进入每一个 Bot 的会话，占用模型上下文，也可能改变工具行为。运行环境不同，这类扩展在 IM 中没有可用场景。

现有的 `settings.json` 扩展覆盖规则只按运行环境生效，没有 Bot 维度。修改共享设置会影响同一台机器上的 `pi`。

## 决定

`runtime.extensions` 与 `bots[].extensions` 都是字符串数组，元素是要加载的扩展标识。数组为空表示限制条件为空，不表示“没有扩展”。

| `runtime.extensions` | `bot.extensions` | 该 Bot 生效的扩展 |
|---|---|---|
| 空 | 空 | 不限制，沿用 Pi 全局资源 |
| 非空 | 空 | 匹配全局清单的扩展 |
| 空 | 非空 | 匹配该 Bot 清单的扩展 |
| 非空 | 非空 | 两侧匹配结果的并集 |

两级模式分别对同一份扩展清单求匹配，再合并并按入口去重。写进 `runtime` 的扩展对所有 Bot 加载，Bot 清单在此基础上追加，无法排除全局扩展。

### 标识

| 写法 | 匹配范围 |
|---|---|
| `npm:@scope/name` | 该包内全部扩展入口，版本号不参与匹配 |
| `npm:@scope/*` | 该作用域下的全部包 |
| `git:https://github.com/x/y` | 按 `settings.json` 中的来源字符串匹配 |
| `extensions/tui-status.ts` | agent directory 下的相对路径，可加 `file:` 前缀 |
| `extensions/tui-tools` | 目录内全部入口 |
| 绝对路径 | 该文件或目录 |

通配符只在末尾或整段生效。`builtin:*` 与 `<inline:*>` 不在清单范围内。

### 加载

启动时用 Pi SDK 的 `DefaultPackageManager` 解析一次扩展清单，保留 Pi 全局设置中已有的启用结果。每次打开会话时按 Bot 的生效清单筛选。

两级清单都为空时，`DefaultResourceLoader` 的构造参数与本决定之前一致，不做限制。

其余三种组合下，构造 `DefaultResourceLoader` 时传入 `noExtensions: true` 与筛选后的入口路径，被排除的扩展在这一步不加载、不执行。`codemode`、`tool_search`、`mcp` 三个内建扩展继续由 `extensionFactories` 注册，始终加载。

技能、提示模板与主题不随扩展清单过滤。技能继续由人格的 `skills` 字段控制，定时任务的 agent 会话同样使用所属 Bot 的清单。

### 生效与诊断

配置改动只在重启 `pi-im` 后生效。不提供控制接口与新增 CLI 子命令。

启动时输出每个 Bot 生效的扩展数量。匹配不到任何扩展的标识写 warning，列出标识与所在层级。配置格式错误由 schema 在启动时直接报错。

## 影响

- IM 会话不再加载终端专用扩展，模型上下文与工具集合按 Bot 收窄。
- `runtime` 与 Bot 的扩展集合无法按 Bot 关闭，只能修改 `runtime`。
- 过滤生效时扩展看到的 `sourceInfo.source` 是临时路径，依赖该字段判断来源的扩展可能受影响；两级都为空时没有这一变化。
- 入口级标识在扩展升级改动路径后会失效，优先写包级或目录级。
- 扩展与技能来自同一个包时，过滤扩展不影响该包的技能，两者由不同配置控制。
