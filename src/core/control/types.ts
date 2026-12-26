import type { ChannelCommandPanelReport, ChannelConnectionState } from "../contracts/channel.ts";
import type { Bot } from "../domain/bot.ts";
import type { PersonaPreset } from "../domain/persona.ts";
import type {
  JobCounts,
  LifecycleEventDecision,
  LifecycleEventKind,
  StateDatabaseInfo,
  TurnState,
} from "../state/types.ts";

export interface GatewayStatus {
  pid: number;
  startedAt: string;
  uptimeSeconds: number;
}

/** 渠道真实运行状态。没有适配器时该渠道不会出现。 */
export interface ChannelStatus {
  botId: string;
  channel: string;
  state: ChannelConnectionState;
  noticeSupported: boolean;
  detail?: string;
  commands?: ChannelCommandPanelReport;
  commandPanelError?: string;
  updatedAt: string;
}

export interface LifecycleLastEventSummary {
  kind: LifecycleEventKind;
  reason: string;
  occurredAt: string;
  decision: LifecycleEventDecision;
  targetCount: number;
  deliveredCount: number;
  failedCount: number;
  unknownCount: number;
}

export interface LifecycleStatus {
  notifyOnExit: boolean;
  notifyOnStart: boolean;
  cooldownSeconds: number;
  lastEvent?: LifecycleLastEventSummary;
}

export interface StatusResponse {
  gateway: GatewayStatus;
  channels: ChannelStatus[];
  queue: Record<TurnState, number>;
  database: StateDatabaseInfo;
  sessions: { bindings: number };
  jobs: JobCounts;
  lifecycle: LifecycleStatus;
}

export interface BotSummary {
  id: string;
  name: string;
  channel: string;
  enabled: boolean;
  personaId: string;
  credentialRef: string;
  hasCredential: boolean;
  model?: { provider: string; id: string };
}

export interface BotDetail extends BotSummary {
  workspace: string;
  busyStrategy: Bot["busyStrategy"];
  /** 渠道支持卡片时是否使用卡片，省略为启用。 */
  cards?: boolean;
  /** 是否使用流式回复，省略为启用。 */
  streaming?: boolean;
  access: Bot["access"];
}

export interface PersonaSummary {
  id: string;
  name: string;
  description?: string;
}

export interface SessionSummary {
  targetKey: string;
  botId: string;
  channel: string;
  tenantOrDomain: string;
  chatId: string;
  threadId?: string;
  personaId: string;
  sessionFile: string;
  createdAt: string;
  workspace: string;
  updatedAt: string;
}

export interface UnknownTurnSummary {
  id: string;
  botId: string;
  eventId: string;
  targetKey: string;
  createdAt: string;
  updatedAt: string;
  error?: string;
}

export interface ResolveUnknownResult {
  id: string;
  state: TurnState;
  targetKey: string;
}

/** 运行期重载处理的 Bot 及其连接结果。 */
export interface ReloadedBot {
  id: string;
  channel: string;
  state: ChannelConnectionState;
  /** 已存在的 Bot 被更新时为 true，新加入时缺省。 */
  updated?: true;
  error?: string;
}

/** `POST /v1/reload` 的响应。 */
export interface ReloadResult {
  bots: ReloadedBot[];
  personas: string[];
}

export type { PersonaPreset };
