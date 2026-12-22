# 技术选型

| 领域 | 选择 |
|---|---|
| 语言 | TypeScript |
| 运行时 | Node.js 24 LTS |
| Agent 运行时 | `@earendil-works/pi-coding-agent` SDK |
| 包管理 | pnpm 单包依赖管理 |
| 分发与安装 | npm 包＋全局安装 |
| 模块格式 | ESM |
| 构建 | 单一 `tsconfig.json`＋`tsc` |
| 测试 | Vitest |
| 格式化与静态检查 | Biome |
| 持久化 | Node.js `node:sqlite` |
| 配置 | JSON＋JSON Schema |
| 人格 | Markdown |
| Schema | TypeBox |
| CLI | Commander.js |
| CLI 控制接口 | HTTP/JSON over Unix Socket |
| 未来 Web 接口 | 网关内可选模块，REST＋SSE，默认关闭且仅 loopback |
| 渠道接入 | 静态渠道注册表，当前内置飞书官方 Node.js SDK 适配器 |
| 服务管理 | systemd 用户服务，登录后启动 |
| 日志 | 标准输出和标准错误，由 journald 收集 |
