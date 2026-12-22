# 构建、测试与发布

本文说明 `pimo` 的构建配置、测试约定、CI 检查和 npm 发布流程。

## 构建配置

- `tsconfig.json` 负责构建：`tsc` 输出 ESM、source map 和类型声明到 `dist/`，保留 `core`、`channel` 和 `cli` 的目录结构；`pnpm build` 随后执行 `scripts/copy-skills.js` 复制内置技能文件。
- `tsconfig.test.json` 仅用于把 `tests/` 纳入类型检查，不参与构建输出。

## 测试约定

测试使用 Vitest 运行（`pnpm test`），核心测试尽量使用真实组件而不伪造替身：

- 运行时测试使用真实 Pi SDK、真实临时 agent directory 和真实扩展文件，不发起模型网络请求。
- 网关测试使用真实 SQLite、真实 `PiRuntime` 和真实 input handler 扩展，不发起模型网络请求。
- 渠道与投递测试使用真实 SDK 标准化、真实临时媒体文件、真实 SQLite、真实 `StreamCommandQueue` 和真实网关事件；入站与出站只测纯转换，不注入传输替身。
- 飞书真实连接测试默认跳过，设置 `PI_IM_FEISHU_APP_ID` 和 `PI_IM_FEISHU_APP_SECRET` 环境变量后才会执行，不伪造连接成功。

## CI 检查

推送到 `main` 分支或提交合并请求时，`.github/workflows/ci.yml` 自动运行：

1. 安装依赖（`pnpm install`）。
2. 依次执行类型检查（`pnpm typecheck`）、测试（`pnpm test`）、静态检查（`pnpm lint`）和构建（`pnpm build`）。
3. 执行 `pnpm check:pack` 校验 npm 发布产物清单：必须包含 `package.json`、`README.md`、`LICENSE`、`dist/cli/index.js` 和 `dist/skills/pimo-jobs/SKILL.md`，并且不允许包含 `dist/` 与上述文件之外的任何路径。

## 发布流程

发布由 Git 标签触发，标签格式为 `v<version>`，必须与 `package.json` 中的 `version` 一致：

```bash
git tag v1.0.1
git push origin v1.0.1
```

`.github/workflows/publish.yml` 的执行步骤如下：

1. 重跑 CI 的全套验收检查。
2. 校验标签版本与 `package.json` 一致，且该版本尚未发布到 npm registry；任一条件不满足直接失败。
3. 使用 `scripts/check-npm-version.js` 校验 npm CLI 版本不低于 `11.5.1`（OIDC 发布前置条件）。
4. 执行 `npm publish` 发布包，成功后创建附带 `tgz` 和 `SHA256SUMS` 的 GitHub Release。

### npm Trusted Publishing 配置

发布认证使用 npm Trusted Publishing：工作流申请 GitHub OIDC 令牌，npm 用它换取短期发布凭证并自动生成 provenance，仓库不需要保存发布 token。

首次发布前需在 npmjs.com 的包设置中添加 GitHub Actions 信任发布者：

- 组织或用户：`kerolt`
- 仓库：`pimo`
- 工作流文件名：`publish.yml`
- 权限：勾选允许 `npm publish`（新建配置默认仅允许 `npm stage publish`）

注意事项：

- 新建的信任关系需要在两天内完成一次成功发布，过期后需重新创建。
- `package.json` 的 `repository.url` 必须与 GitHub 仓库地址一致。
