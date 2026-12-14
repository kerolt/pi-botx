import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import {
  DefaultPackageManager,
  type PathMetadata,
  type SettingsManager,
} from "@earendil-works/pi-coding-agent";

/** 一条可加载的 Pi 扩展入口。 */
export interface ExtensionEntry {
  /** 入口文件绝对路径。 */
  path: string;
  /** 便于日志阅读的标识。 */
  id: string;
  /** 参与清单匹配的全部键，带 `npm:`、`git:` 或 `file:` 前缀。 */
  keys: readonly string[];
}

/** 启动时解析出的扩展候选集合。 */
export interface ExtensionCatalog {
  agentDir: string;
  entries: readonly ExtensionEntry[];
}

export type ExtensionPatternLevel = "runtime" | "bot";

export interface UnknownExtensionPattern {
  pattern: string;
  level: ExtensionPatternLevel;
}

/** 一条被选中的扩展，记录它来自哪一级清单。 */
export interface SelectedExtension {
  entry: ExtensionEntry;
  fromRuntime: boolean;
  fromBot: boolean;
}

export interface ExtensionSelection {
  /** 两级清单都为空，沿用 Pi 全局资源。 */
  unrestricted: boolean;
  selected: SelectedExtension[];
  unknown: UnknownExtensionPattern[];
}

/**
 * 用 Pi 的包管理器解析一次全局设置，得到当前可用的扩展入口。
 * 解析结果已经应用了 `settings.json` 中的启用与禁用规则。
 */
export async function buildExtensionCatalog(input: {
  agentDir: string;
  cwd: string;
  settingsManager: SettingsManager;
}): Promise<ExtensionCatalog> {
  const manager = new DefaultPackageManager({
    cwd: input.cwd,
    agentDir: input.agentDir,
    settingsManager: input.settingsManager,
  });
  const resolved = await manager.resolve();

  const entries = resolved.extensions
    .filter((resource) => resource.enabled)
    .map((resource) => toEntry(resource.path, resource.metadata, input.agentDir));

  return { agentDir: input.agentDir, entries };
}

/**
 * 按 ADR 0025 的四种组合计算生效扩展。
 * 两级非空时取并集，同一入口只出现一次，顺序沿用清单解析顺序。
 */
export function selectExtensions(
  catalog: ExtensionCatalog,
  runtimePatterns: readonly string[] | undefined,
  botPatterns: readonly string[] | undefined,
): ExtensionSelection {
  const runtime = runtimePatterns ?? [];
  const bot = botPatterns ?? [];

  if (runtime.length === 0 && bot.length === 0) {
    return {
      unrestricted: true,
      selected: catalog.entries.map((entry) => ({ entry, fromRuntime: false, fromBot: false })),
      unknown: [],
    };
  }

  const runtimeMatchers = runtime.map((pattern) => compilePattern(pattern, catalog.agentDir));
  const botMatchers = bot.map((pattern) => compilePattern(pattern, catalog.agentDir));
  const unknown: UnknownExtensionPattern[] = [];

  for (const pattern of runtimeMatchers) {
    if (!catalog.entries.some((entry) => matches(entry, pattern.regex))) {
      unknown.push({ pattern: pattern.raw, level: "runtime" });
    }
  }

  for (const pattern of botMatchers) {
    if (!catalog.entries.some((entry) => matches(entry, pattern.regex))) {
      unknown.push({ pattern: pattern.raw, level: "bot" });
    }
  }

  const selected = catalog.entries.flatMap((entry) => {
    const fromRuntime = runtimeMatchers.some((pattern) => matches(entry, pattern.regex));
    const fromBot = botMatchers.some((pattern) => matches(entry, pattern.regex));

    return fromRuntime || fromBot ? [{ entry, fromRuntime, fromBot }] : [];
  });

  return { unrestricted: false, selected, unknown };
}

/** 一行启动日志，说明该 Bot 的扩展限制。 */
export function extensionSelectionSummary(selection: ExtensionSelection): string {
  if (selection.unrestricted) {
    return "不限制扩展，沿用 Pi 全局资源";
  }

  const runtime = selection.selected.filter((item) => item.fromRuntime).length;
  const bot = selection.selected.filter((item) => item.fromBot).length;

  return `生效 ${selection.selected.length} 个扩展（匹配全局清单 ${runtime} 项，匹配 Bot 清单 ${bot} 项）`;
}

/** 未匹配标识的告警文本，按两级清单分别说明。 */
export function extensionSelectionWarnings(selection: ExtensionSelection): string[] {
  return selection.unknown.map(
    (item) =>
      `${item.level === "runtime" ? "runtime.extensions" : "Bot extensions"} 中的标识未匹配到扩展：${item.pattern}`,
  );
}

interface CompiledPattern {
  raw: string;
  regex: RegExp;
}

function compilePattern(raw: string, agentDir: string): CompiledPattern {
  return { raw, regex: wildcardRegExp(patternKey(raw, agentDir)) };
}

/** 把清单项归一化为带前缀的匹配键。 */
export function patternKey(raw: string, agentDir: string): string {
  const trimmed = raw.trim();

  if (trimmed.startsWith("npm:")) {
    return `npm:${npmPackageName(trimmed.slice("npm:".length))}`;
  }

  if (trimmed.startsWith("git:")) {
    return `git:${trimmed.slice("git:".length)}`;
  }

  const withoutPrefix = trimmed.startsWith("file:") ? trimmed.slice("file:".length) : trimmed;
  const absolute = isAbsolute(withoutPrefix) ? withoutPrefix : resolve(agentDir, withoutPrefix);
  const rel = relative(agentDir, absolute);
  const value = rel === "" || rel.startsWith("..") ? absolute : rel;

  return `file:${toPosix(value)}`;
}

/** `*` 匹配任意字符，其余字符按字面量处理。 */
function wildcardRegExp(key: string): RegExp {
  const pattern = key
    .split("*")
    .map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
    .join(".*");

  return new RegExp(`^${pattern}$`);
}

function matches(entry: ExtensionEntry, regex: RegExp): boolean {
  return entry.keys.some((key) => regex.test(key));
}

function toEntry(path: string, metadata: PathMetadata, agentDir: string): ExtensionEntry {
  if (metadata.origin === "package") {
    const base = packageBase(metadata, agentDir);
    const entry = relative(metadata.baseDir ?? dirname(path), path);
    const entryKey = `${base}#${toPosix(entry)}`;

    return { path, id: entryKey, keys: [base, entryKey] };
  }

  const keys = localKeys(path, agentDir);

  return { path, id: keys[0] ?? `file:${toPosix(path)}`, keys };
}

function packageBase(metadata: PathMetadata, agentDir: string): string {
  const { source, baseDir } = metadata;

  if (source.startsWith("npm:")) {
    return `npm:${npmPackageName(source.slice("npm:".length))}`;
  }

  if (baseDir !== undefined && isLocalSource(source)) {
    return localFileKey(baseDir, agentDir);
  }

  return `git:${source.replace(/^git:/, "")}`;
}

function localKeys(path: string, agentDir: string): string[] {
  const keys = [localFileKey(path, agentDir)];
  const rel = relative(agentDir, path);

  if (rel === "" || rel.startsWith("..")) {
    return keys;
  }

  let directory = dirname(rel);

  while (directory !== "." && directory !== "") {
    keys.push(`file:${toPosix(directory)}`);
    directory = dirname(directory);
  }

  return keys;
}

function localFileKey(path: string, agentDir: string): string {
  const rel = relative(agentDir, path);

  if (rel === "") {
    return `file:${toPosix(agentDir)}`;
  }

  return rel.startsWith("..") ? `file:${toPosix(path)}` : `file:${toPosix(rel)}`;
}

function isLocalSource(source: string): boolean {
  return (
    source.startsWith("/") ||
    source.startsWith("./") ||
    source.startsWith("../") ||
    source.startsWith("~")
  );
}

/** 去掉 npm 规格中的版本号，保留作用域。 */
function npmPackageName(spec: string): string {
  const trimmed = spec.trim();

  if (trimmed.startsWith("@")) {
    const slash = trimmed.indexOf("/");
    const at = trimmed.indexOf("@", slash === -1 ? 1 : slash);
    return at === -1 ? trimmed : trimmed.slice(0, at);
  }

  const at = trimmed.indexOf("@");
  return at === -1 ? trimmed : trimmed.slice(0, at);
}

function toPosix(path: string): string {
  return path.split(sep).join("/");
}
