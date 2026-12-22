#!/usr/bin/env node
// 校验 npm 发布产物清单。需要先执行 pnpm build，dist 不存在时必然失败。
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const projectRoot = fileURLToPath(new URL("../", import.meta.url));

/** 发布产物必须包含的文件。 */
const REQUIRED = [
  "package.json",
  "README.md",
  "LICENSE",
  "dist/cli/index.js",
  "dist/skills/pimo-jobs/SKILL.md",
];

/** 允许出现在产物里的路径前缀。files 字段回退时，源码与测试会混进来。 */
const ALLOWED_PREFIXES = ["dist/"];

function isAllowed(path) {
  return ALLOWED_PREFIXES.some((prefix) => path.startsWith(prefix)) || REQUIRED.includes(path);
}

const raw = execFileSync("npm", ["pack", "--dry-run", "--json"], {
  cwd: projectRoot,
  encoding: "utf8",
});
const parsed = JSON.parse(raw);
// npm 11 起按包名分组输出对象，旧版本直接输出数组。
const manifest = Array.isArray(parsed) ? parsed[0] : Object.values(parsed)[0];

if (manifest === undefined) {
  console.error("npm pack --dry-run 没有返回任何包");
  process.exit(1);
}

const paths = manifest.files.map((file) => file.path);
const missing = REQUIRED.filter((path) => !paths.includes(path));
const unexpected = paths.filter((path) => !isAllowed(path));

for (const path of missing) {
  console.error(`产物缺少 ${path}`);
}

for (const path of unexpected) {
  console.error(`产物包含不该发布的 ${path}`);
}

if (missing.length > 0 || unexpected.length > 0) {
  process.exit(1);
}

const size = (manifest.unpackedSize / 1024 / 1024).toFixed(2);
console.log(`${manifest.name}@${manifest.version}：${paths.length} 个文件，解包 ${size} MiB`);
