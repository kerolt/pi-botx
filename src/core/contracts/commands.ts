/**
 * 网关控制命令清单。聊天内的帮助文本与渠道原生命令面板都从这里读取，
 * 保证两处展示的描述来自同一份定义。
 */
const COMMAND_LIST = [
  { name: "/help", description: "查看命令列表" },
  { name: "/status", description: "查看当前会话与上下文状态" },
  { name: "/new", description: "解除绑定并新建会话" },
  { name: "/stop", description: "停止当前回答" },
  { name: "/steer", usage: "<文字>", description: "向当前回答补充说明" },
  { name: "/compact", description: "压缩会话上下文" },
  { name: "/preset", usage: "[id]", adminOnly: true, description: "查看或切换默认人格" },
  {
    name: "/model",
    usage: "[provider/id|default]",
    adminOnly: true,
    description: "查看或切换默认模型",
  },
  { name: "/workspace", usage: "[路径|default]", adminOnly: true, description: "查看或切换工作区" },
  { name: "/init", usage: "<描述>", adminOnly: true, description: "生成工作区 AGENTS.md" },
  {
    name: "/job",
    usage: "<list|pause|resume|remove> [id]",
    adminOnly: true,
    description: "管理当前聊天的定时任务",
  },
  { name: "/history", usage: "[1-30]", description: "查看会话最近消息" },
  {
    name: "/streaming",
    usage: "[on|off]",
    adminOnly: true,
    description: "查看或即时切换流式回复",
  },
] as const;

export type CommandName = (typeof COMMAND_LIST)[number]["name"];

/** 一条命令的展示定义。`usage` 是命令名之后的参数写法。 */
export interface CommandSpec {
  readonly name: string;
  readonly description: string;
  readonly usage?: string;
  readonly adminOnly?: boolean;
}

export const COMMAND_SPECS: readonly CommandSpec[] = COMMAND_LIST;

/** 规范名列表，顺序与帮助文本和命令面板一致。 */
export const COMMAND_NAMES: readonly CommandName[] = COMMAND_LIST.map((spec) => spec.name);
