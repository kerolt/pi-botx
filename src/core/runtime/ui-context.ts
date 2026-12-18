import {
  type ExtensionUIContext,
  type ExtensionUIDialogOptions,
  initTheme,
  type Theme,
} from "@earendil-works/pi-coding-agent";
import { RuntimeError } from "./errors.ts";

/** Pi 的全局主题实例键，与 SDK 内部使用同一个 `Symbol.for`。 */
const THEME_KEY = Symbol.for("@earendil-works/pi-coding-agent:theme");

/** IM 场景的交互回调，由 `SessionHandle` 实现。 */
export interface ImUiCallbacks {
  select: (
    title: string,
    options: string[],
    opts?: ExtensionUIDialogOptions,
  ) => Promise<string | undefined>;
  confirm: (title: string, message: string, opts?: ExtensionUIDialogOptions) => Promise<boolean>;
  input: (
    title: string,
    placeholder?: string,
    opts?: ExtensionUIDialogOptions,
  ) => Promise<string | undefined>;
  notify: (message: string, type?: "info" | "warning" | "error") => void;
  /** 多行编辑器在 IM 场景按普通文本输入处理。 */
  editor: (title: string, prefill?: string) => Promise<string | undefined>;
}

/**
 * 构造 IM 场景的 `ExtensionUIContext`。交互请求转成聊天里的提问，
 * 终端专用能力（状态栏、组件、主题定制）为空实现。
 */
export function createImUiContext(callbacks: ImUiCallbacks): ExtensionUIContext {
  return {
    select: callbacks.select,
    confirm: callbacks.confirm,
    input: callbacks.input,
    notify: callbacks.notify,
    onTerminalInput: () => () => {},
    setStatus: () => {},
    setWorkingMessage: () => {},
    setWorkingVisible: () => {},
    setWorkingIndicator: () => {},
    setHiddenThinkingLabel: () => {},
    setWidget: () => {},
    setFooter: () => {},
    setHeader: () => {},
    setTitle: () => {},
    custom: async () => {
      throw new RuntimeError("IM 场景不支持自定义终端组件");
    },
    pasteToEditor: () => {},
    setEditorText: () => {},
    getEditorText: () => "",
    editor: callbacks.editor,
    addAutocompleteProvider: () => {},
    setEditorComponent: () => {},
    getEditorComponent: () => undefined,
    get theme(): Theme {
      return currentTheme();
    },
    getAllThemes: () => [],
    getTheme: () => undefined,
    setTheme: () => ({ success: false, error: "IM 场景不支持切换主题" }),
    getToolsExpanded: () => false,
    setToolsExpanded: () => {},
  };
}

/** 扩展可能读取 `ui.theme` 做配色，首次访问时初始化 SDK 的全局主题。 */
function currentTheme(): Theme {
  const scope = themeScope();

  if (scope[THEME_KEY] === undefined) {
    initTheme();
  }

  const theme = scope[THEME_KEY];

  if (theme === undefined) {
    throw new RuntimeError("Pi 主题初始化失败");
  }

  return theme;
}

function themeScope(): Record<symbol, Theme | undefined> {
  return globalThis as unknown as Record<symbol, Theme | undefined>;
}
