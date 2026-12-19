# 改名为 pi-botx 并发布 1.0.0

状态：已实施，待提交、打标签与发布。

## 名称约定

| 项目 | 取值 |
|---|---|
| GitHub 仓库 | `kerolt/pi-botx` |
| npm 包名 | `@kerolt/pi-botx` |
| 规范命令名 | `pi-botx` |
| 附加 bin 别名 | `pbx` |
| 版本 | `1.0.0` |
| systemd 用户单元 | `pi-botx.service` |
| 单元归属标记 | `# X-PiBotx-Managed=pi-botx` |

保持不变的内容：环境变量 `PI_IM_DATA_DIR`、`PI_IM_WORKSPACE`、`PI_IM_FEISHU_APP_ID`、`PI_IM_FEISHU_APP_SECRET`；默认数据目录 `<agentDir>/im`；默认工作区 `$HOME/.pi/im`；控制 Socket `<dataDir>/control.sock`；源码标识符 `PiImConfig`、`PiImPaths`、`resolvePiImPaths` 等；内建技能目录 `skills/pi-im-jobs` 与技能 `name`。

## 破坏性变更判定

1.0.0 属于破坏性变更：包名、命令名、systemd 单元名与归属标记全部变更，旧命令 `pi-im upgrade` 不再作为升级入口。旧包的 `upgrade` 仍以 `@kerolt/pi-im@latest` 为安装目标，只能停留在旧包版本，无法到达 `@kerolt/pi-botx`；旧包保持 0.10.0 不再发布新版本。

数据目录、默认工作区与环境变量名称保持不变，用户的配置、凭据、人格、状态库、会话与媒体文件继续可用。升级通过新包提供的 `pi-botx migrate` 命令完成，旧服务的移除、旧包的卸载与新服务的安装都集中在该命令中。

## 外部平台

1. 在 GitHub 将仓库 `kerolt/pi-im` 改名为 `kerolt/pi-botx`，并把本地 `origin` 改为 `git@github.com:kerolt/pi-botx.git`。
2. 在 npm 上确认 `@kerolt/pi-botx@1.0.0` 尚未发布。当前查询结果为 404，包名可用。
3. 在 npmjs.com 为新包配置 Trusted Publishing：组织或用户 `kerolt`，仓库 `pi-botx`，工作流文件 `publish.yml`，并勾选允许 `npm publish`。信任关系建立后需要在两天内完成一次成功发布。
4. 旧包 `@kerolt/pi-im` 不再发布新版本，其 Trusted Publishing 配置无需修改；如果之后需要发布迁移提示版本，再更新其仓库名。
5. 发布说明与 README 写明 1.0.0 为破坏性变更，以及从旧命令迁移到 `pi-botx` 的步骤。

## 包元数据

修改 `package.json`：

- `name` 从 `@kerolt/pi-im` 改为 `@kerolt/pi-botx`。
- `version` 从 `0.10.0` 改为 `1.0.0`。
- `repository.url`、`bugs.url`、`homepage` 指向 `github.com/kerolt/pi-botx`。
- `bin` 改为两个键：`"pi-botx": "./dist/cli/index.js"` 与 `"pbx": "./dist/cli/index.js"`。
- `files`、`publishConfig`、`engines`、`packageManager`、依赖与脚本保持不变。
- `LICENSE` 的版权行 `pi-im contributors` 改为 `pi-botx contributors`。

## 命令名称与提示文本

修改源码中的用户可见文本，不改任何类名、函数名、变量名与导出符号。

- `src/cli/main.ts`：`.name("pi-im")` 改为 `.name("pi-botx")`；命令描述改为 `pi-botx 网关与控制命令`；`upgrade` 描述改为 `升级全局安装的 pi-botx`。
- `src/cli/commands/run.ts`：启动、停止中、停止完成三处提示改为 `pi-botx`。
- `src/cli/commands/bot.ts`、`session.ts`、`send.ts`、`job.ts`、`manage.ts`、`upgrade.ts`：所有提示中的 `pi-im start`、`pi-im run`、`pi-im restart` 改为 `pi-botx start`、`pi-botx run`、`pi-botx restart`。
- `src/core/control/lock.ts`：`已有 pi-im 进程在运行` 改为 `已有 pi-botx 进程在运行`。
- `src/core/gateway/bot-config.ts`：`请用 pi-im service restart 重启服务` 改为 `pi-botx`。
- `src/core/config/migrate.ts` 与 `src/core/state/migrations.ts`：`请升级 pi-im` 改为 `请升级 pi-botx`。
- `src/cli/setup.ts`：日志前缀 `[pi-im:extensions]` 改为 `[pi-botx:extensions]`。
- `src/core/delivery/service.ts`：日志前缀 `[pi-im:delivery]` 改为 `[pi-botx:delivery]`。
- 源码注释中描述项目与命令的 `pi-im` 文本改为 `pi-botx`。
- `skills/pi-im-jobs/SKILL.md`：`description` 与正文里的 `pi-im 定时任务` 改为 `pi-botx 定时任务`；目录名与 `name: pi-im-jobs` 保留。

## systemd 用户服务

修改 `src/cli/systemd/unit.ts` 与 `src/cli/systemd/service.ts`：

- `UNIT_NAME` 改为 `pi-botx.service`。
- `OWNERSHIP_KEY` 改为 `X-PiBotx-Managed`，`OWNERSHIP_MARKER` 改为 `# X-PiBotx-Managed=pi-botx`。
- `service.ts` 的默认单元名改为 `pi-botx.service`，归属判断中的取值从 `"pi-im"` 改为 `"pi-botx"`。
- 单元描述默认值从 `Pi IM gateway` 改为 `Pi BotX gateway`。
- 旧的 `pi-im.service` 与旧归属标记属于已安装用户的现场状态。安装、启动与卸载流程读取管理器选中的单元之前，先检查旧单元路径是否存在：存在时直接报错，提示用户运行 `pi-botx migrate`。不自动删除旧单元。

## 迁移命令

新增 `pi-botx migrate`，`pbx migrate` 为同一入口。该命令作为替换旧 `pi-im` 安装的升级脚本，按顺序执行以下工作，每一步完成后才进入下一步，任何一步失败都直接以非零退出码结束并输出失败位置，不自动回退：

1. 检查旧单元 `pi-im.service`：读取 systemd 选中的 `FragmentPath`，校验它是带 `X-PiIm-Managed=pi-im` 标记的普通文件；符号链接、缺失标记或路径异常时直接报错，不做任何改动。单元存在时停止、禁用并删除单元，随后执行 `daemon-reload`。单元不存在时跳过并记录。
2. 检查旧全局包 `@kerolt/pi-im`：已安装时执行 `npm uninstall -g @kerolt/pi-im`，未安装时跳过并记录。卸载后确认 `pi-im` 命令不存在。
3. 检查新单元 `pi-botx.service`：已存在且带 `X-PiBotx-Managed=pi-botx` 标记时复用，不带标记或为符号链接时直接报错，不覆盖。
4. 复用 `service install` 的安装逻辑生成、启用并启动 `pi-botx.service`。
5. 输出迁移结果：旧单元处理结果、旧包卸载结果、新单元安装结果与数据目录保留说明。

交互确认，确认提示写标准错误，结果写标准输出。重复执行时，已处理的步骤报告为跳过，使失败后可以重新运行。不修改配置、不删除数据目录、不改变环境变量名称。
- 单元内的 `PI_CODING_AGENT_DIR`、`UnsetEnvironment=PI_IM_DATA_DIR`、`ExecStart` 参数与路径解析逻辑保持不变。

## 说明文本与文档

- `README.md`：标题、安装命令、包名、命令示例、systemd 单元名、归属标记、升级命令示例、Trusted Publishing 说明与数据目录说明中的旧名称统一替换。安装部分写明三个命令：`npm install -g @kerolt/pi-botx`、`pi-botx --version`、`pbx --version`。新增“从 pi-im 迁移”章节，说明 1.0.0 的破坏性变更、旧 `pi-im upgrade` 无法升级到新包，以及 `pi-botx migrate` 的用法。
- `docs/cli.md`：命令表中的命令名、单元名、归属标记与正文提示统一替换；新增 `pi-botx migrate` 的说明。

- `docs/architecture.md`、`docs/glossary.md`：项目名、命令名、单元名与架构图中的参与者名称统一替换。
- `docs/adr/` 下的历史 ADR 正文保留原命令名，作为当时的决策记录。新增 `docs/adr/0027-pi-botx-naming.md`，记录本次名称变更、破坏性变更的判定、名称对照与迁移命令。
- `scripts/check-pack.js` 的 `REQUIRED` 保留 `dist/skills/pi-im-jobs/SKILL.md`，技能目录名未变。

## 测试

- `tests/cli/manifest.test.ts`：包名断言改为 `@kerolt/pi-botx`，`bin` 断言改为 `{ "pi-botx": "./dist/cli/index.js", "pbx": "./dist/cli/index.js" }`，补充版本 `1.0.0` 断言。
- `tests/cli/upgrade.test.ts`：安装命令断言改为 `npm install --global @kerolt/pi-botx@latest`，用例标题同步更新。
- `tests/cli/systemd-unit.test.ts`：归属标记、归属值、默认单元名与单元描述断言改为新名称，增加旧 `pi-im.service` 存在时拒绝安装的用例。
- `tests/cli/systemd-commands.test.ts`：归属标记断言改为 `X-PiBotx-Managed=pi-botx`，单元名改为 `pi-botx.service`。
- `tests/cli/duplicate-start.test.ts`：进程冲突提示断言改为 `已有 pi-botx 进程在运行`。
- `tests/gateway/preset.test.ts`：重启提示断言改为 `pi-botx service restart`。
- `tests/cli/management.test.ts` 中模拟的 CLI 名称 `pi-im` 改为 `pi-botx`。
- 新增 `tests/cli/migrate.test.ts`：覆盖旧单元带标记时停止、禁用、删除并执行 `daemon-reload`；旧单元缺失标记、为符号链接或路径异常时直接报错；旧包已安装时执行卸载，未安装时跳过；新单元带新标记时复用，不带标记时拒绝；重复执行时各步骤报告跳过；任一步失败时以非零退出码结束且不执行后续步骤。
- 测试临时目录前缀、fixture 路径与模型名中的 `pi-im` 属于测试数据，保持原样。

## 实施顺序

1. 完成外部平台改名与 npm 信任配置。
2. 修改 `package.json`、`LICENSE`、源码文本与 systemd 模块。
3. 实现 `migrate` 命令与旧单元检测逻辑，补充 `tests/cli/migrate.test.ts`。
4. 更新 README、CLI 文档、架构文档与新增 ADR 0027。
5. 更新测试断言。
6. 执行 `pnpm install`、`pnpm typecheck`、`pnpm test`、`pnpm lint`、`pnpm build`、`pnpm check:pack`。
7. 本地校验构建产物：`node dist/cli/index.js --version` 输出 `1.0.0`；`npm link` 后 `pi-botx --help` 与 `pbx --help` 均可用；检查 `pi-botx.service` 渲染结果中的单元名与归属标记。
8. 提交改动，打标签 `v1.0.0` 并推送，由 `publish.yml` 完成 npm 发布与 GitHub Release。
9. 确认 npm 页面的 `bin` 字段同时包含 `pi-botx` 与 `pbx`，Release 附件包含 `.tgz` 与 `SHA256SUMS`，Release 正文包含旧用户迁移步骤。

## 旧用户迁移步骤

写入 README 与 GitHub Release 正文：

1. 执行 `npm install -g @kerolt/pi-botx`。新包与旧包的 bin 名称不同，可以与旧包并存安装。
2. 执行 `pi-botx migrate`，首个交互提示确认后由命令停止并移除旧 `pi-im.service`、卸载 `@kerolt/pi-im`、安装并启动 `pi-botx.service`。`pbx migrate` 效果相同。
3. 执行 `pi-botx status` 检查服务与渠道状态。

数据目录、默认工作区与环境变量名称未变，第 1 步完成后原配置与状态库直接可用。

## 验收标准

- `pi-botx --version` 与 `pbx --version` 都输出 `1.0.0`。
- `package.json`、npm 包、GitHub 仓库、systemd 单元与归属标记使用新名称。
- 所有用户可见提示与文档正文使用 `pi-botx`，历史 ADR 除外。
- `PI_IM_*` 环境变量、默认数据目录、默认工作区与源码标识符未变。
- `pnpm typecheck`、`pnpm test`、`pnpm lint`、`pnpm build`、`pnpm check:pack` 全部通过。
- 旧 `pi-im.service` 存在时，安装新单元直接报错并提示运行 `pi-botx migrate`。
- 迁移完成后旧单元与旧包被移除，原数据目录保留且新服务正常运行；重复执行不产生错误。
