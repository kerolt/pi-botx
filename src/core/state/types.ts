import { StateError } from "./errors.ts";

/** Turn 的生命周期状态。`unknown` 表示执行结果无法确认，禁止自动重发。 */
export const TURN_STATES = [
  "queued",
  "running",
  "succeeded",
  "failed",
  "unknown",
  "cancelled",
] as const;

export type TurnState = (typeof TURN_STATES)[number];

/** `updateState` 允许写入的终态。`running` 只能由 `claimNext` 产生。 */
export type TurnFinalState = Exclude<TurnState, "queued" | "running">;

/**
 * 严格状态转换表。`queued` 只能被取消或直接失败，
 * `running` 只能进入终态，终态不可再变更。
 */
const TURN_TRANSITIONS: Record<TurnState, readonly TurnState[]> = {
  queued: ["cancelled", "failed"],
  running: ["succeeded", "failed", "unknown", "cancelled"],
  succeeded: [],
  failed: [],
  unknown: [],
  cancelled: [],
};

export function isTurnState(value: string): value is TurnState {
  return (TURN_STATES as readonly string[]).includes(value);
}

/** 校验一次状态变更是否合法，非法变更直接抛出 StateError。 */
export function assertTurnTransition(from: TurnState, to: TurnState): void {
  if (!TURN_TRANSITIONS[from].includes(to)) {
    throw new StateError(`Turn 不能从 ${from} 变更为 ${to}`);
  }
}

/** 会话绑定：某个投递目标当前使用的 Pi Session 与创建时的人格快照。 */
export interface SessionBinding {
  /** 由 `deliveryTargetKey()` 生成。 */
  targetKey: string;
  botId: string;
  channel: string;
  tenantOrDomain: string;
  chatId: string;
  threadId?: string;
  /** Pi Session 文件路径。 */
  sessionFile: string;
  personaId: string;
  /** 创建 Session 时的人格正文快照。 */
  personaSnapshot: string;
  /** 创建 Session 时保存的完整 PersonaPreset 定义（JSON）。 */
  personaDefinition?: string;
  createdAt: string;
  updatedAt: string;
}

export type SessionBindingInput = Omit<SessionBinding, "createdAt" | "updatedAt">;

/** 已接受的入站事件，用于按 botId + eventId 持久去重并记录会话类型。 */
export interface InboundEventRecord {
  botId: string;
  eventId: string;
  targetKey: string;
  receivedAt: string;
  conversationType?: string;
}

/** 一次入站消息触发的任务。 */
export interface Turn {
  id: string;
  botId: string;
  eventId: string;
  targetKey: string;
  state: TurnState;
  createdAt: string;
  updatedAt: string;
  startedAt?: string;
  finishedAt?: string;
  error?: string;
  /** 入站消息的完整 JSON，用于重启后恢复排队任务。 */
  payloadJson?: string;
}

export interface EnqueueTurnInput {
  id: string;
  botId: string;
  eventId: string;
  targetKey: string;
  createdAt?: string;
  payloadJson?: string;
  /** 初始状态。立即命令直接以 `cancelled` 落库，重启后不会恢复执行。 */
  state?: "queued" | "cancelled";
}

export interface TurnUpdateOptions {
  error?: string;
}

/** 投递回执状态。`unknown` 表示结果无法确认，不得自动重发。 */
export type DeliveryStatus = "delivered" | "failed" | "unknown";

/** 出站投递回执记录。 */
export interface DeliveryReceiptRecord {
  id: string;
  turnId: string;
  targetKey: string;
  botId: string;
  channel: string;
  status: DeliveryStatus;
  platformMessageId?: string;
  error?: string;
  createdAt: string;
}

export interface DeliveryReceiptInput {
  id: string;
  turnId: string;
  targetKey: string;
  botId: string;
  channel: string;
  status: DeliveryStatus;
  platformMessageId?: string;
  error?: string;
  createdAt?: string;
}

/** 交互请求的生命周期状态。只有 `pending` 可以离开。 */
export const INTERACTION_STATES = ["pending", "answered", "cancelled", "expired"] as const;

export type InteractionState = (typeof INTERACTION_STATES)[number];

/** 交互请求离开 `pending` 时允许写入的状态。 */
export type InteractionFinalState = Exclude<InteractionState, "pending">;

/** 状态库中的交互请求记录，请求本体保留完整 JSON。 */
export interface InteractionRecord {
  requestId: string;
  botId: string;
  targetKey: string;
  /** 等待回答的回合，重启后可能已经结束。 */
  turnId?: string;
  /** 提问所在会话类型，回答鉴权时使用。 */
  conversationType?: string;
  requestJson: string;
  state: InteractionState;
  createdAt: string;
  settledAt?: string;
  answerJson?: string;
}

/** 创建交互请求时写入的字段。 */
export interface InteractionCreateInput {
  requestId: string;
  botId: string;
  targetKey: string;
  turnId?: string;
  conversationType?: string;
  requestJson: string;
  createdAt?: string;
}

/** 启动恢复结果，用于状态输出与诊断。 */
export interface RecoveryReport {
  queuedTurns: number;
  markedUnknown: number;
  cancelledInteractions: number;
}

/** 定时任务的执行方式。 */
export const JOB_KINDS = ["agent", "command"] as const;

export type JobKind = (typeof JOB_KINDS)[number];

/** 任务结果的投递形式：Markdown 消息或渠道卡片。 */
export const JOB_DELIVERIES = ["markdown", "card"] as const;

export type JobDelivery = (typeof JOB_DELIVERIES)[number];

/** 定时任务的生命周期状态。`done` 只用于一次性任务。 */
export const JOB_STATUSES = ["active", "paused", "done"] as const;

export type JobStatus = (typeof JOB_STATUSES)[number];

/**
 * 一次到期的执行记录状态。`missed` 表示迟到超出补跑窗口，
 * `skipped` 表示同一任务已有运行中的轮次，`unknown` 表示结果无法确认。
 */
export const JOB_RUN_STATES = [
  "missed",
  "skipped",
  "running",
  "succeeded",
  "failed",
  "unknown",
  "cancelled",
] as const;

export type JobRunState = (typeof JOB_RUN_STATES)[number];

/** 运行记录离开 `running` 时允许写入的状态。 */
export type JobRunFinalState = Exclude<JobRunState, "running">;

/** 状态库中的定时任务定义与调度位置。 */
export interface ScheduledJob {
  id: string;
  botId: string;
  channel: string;
  tenantOrDomain: string;
  chatId: string;
  threadId?: string;
  creatorId: string;
  creatorName: string;
  title: string;
  kind: JobKind;
  prompt?: string;
  command?: string;
  /** `provider/id` 形式，省略时按 Bot 与 Pi 默认模型解析。 */
  model?: string;
  expression: string;
  timezone: string;
  catchUpMinutes?: number;
  delivery: JobDelivery;
  status: JobStatus;
  failureCount: number;
  nextRunAt?: string;
  lastRunAt?: string;
  createdAt: string;
  updatedAt: string;
}

export interface ScheduledJobInput {
  id: string;
  botId: string;
  channel: string;
  tenantOrDomain: string;
  chatId: string;
  threadId?: string;
  creatorId: string;
  creatorName: string;
  title: string;
  kind: JobKind;
  prompt?: string;
  command?: string;
  model?: string;
  expression: string;
  timezone: string;
  catchUpMinutes?: number;
  delivery?: JobDelivery;
  status?: JobStatus;
  nextRunAt?: string;
}

/** 修改任务时允许写入的字段，省略表示保持原值。 */
export interface ScheduledJobPatch {
  title?: string;
  prompt?: string;
  command?: string;
  model?: string | null;
  expression?: string;
  timezone?: string;
  catchUpMinutes?: number | null;
  delivery?: JobDelivery;
  status?: JobStatus;
  nextRunAt?: string | null;
  failureCount?: number;
}

/** 一次到期的定时任务执行记录。 */
export interface ScheduledJobRun {
  id: string;
  jobId: string;
  occurrenceAt: string;
  state: JobRunState;
  sessionFile?: string;
  messageId?: string;
  error?: string;
  startedAt?: string;
  finishedAt?: string;
}

export interface ScheduledJobRunInput {
  id: string;
  jobId: string;
  occurrenceAt: string;
  state: JobRunState;
  sessionFile?: string;
  messageId?: string;
  error?: string;
  startedAt?: string;
  finishedAt?: string;
}

/** 定时任务汇总，供状态输出与诊断使用。 */
export interface JobCounts {
  active: number;
  paused: number;
  done: number;
  running: number;
}

/** 每个目标键最早的排队任务，调度器据此遍历可领取会话。 */
export interface QueuedTarget {
  targetKey: string;
  createdAt: string;
}

/** 对 unknown 任务的显式处理方式。 */
export type TurnResolutionAction = "retry" | "discard";

/** 状态库诊断信息，供 `status` 和 `doctor` 使用。 */
export interface StateDatabaseInfo {
  schemaVersion: number;
  journalMode: string;
  foreignKeys: boolean;
  busyTimeoutMs: number;
}

/** 生命周期事件类型。 */
export const LIFECYCLE_EVENT_KINDS = ["exit", "start"] as const;

export type LifecycleEventKind = (typeof LIFECYCLE_EVENT_KINDS)[number];

/** 生命周期通知处理决策。 */
export const LIFECYCLE_EVENT_DECISIONS = [
  "sent",
  "disabled",
  "suppressed_duplicate",
  "suppressed_cooldown",
  "no_targets",
  "no_capable_channel",
  "send_failed",
] as const;

export type LifecycleEventDecision = (typeof LIFECYCLE_EVENT_DECISIONS)[number];

/** 单目标生命周期提示的投递结果。 */
export const LIFECYCLE_DELIVERY_STATUSES = ["delivered", "failed", "unknown", "skipped"] as const;

export type LifecycleDeliveryStatus = (typeof LIFECYCLE_DELIVERY_STATUSES)[number];

/** 状态库中的生命周期事件记录。 */
export interface LifecycleEventRecord {
  id: string;
  kind: LifecycleEventKind;
  reason: string;
  serviceResult?: string;
  exitCode?: string;
  exitStatus?: string;
  invocationId?: string;
  occurredAt: string;
  decision: LifecycleEventDecision;
  targetCount: number;
  deliveredCount: number;
  failedCount: number;
  unknownCount: number;
  detail?: string;
}

export interface LifecycleEventInput {
  id: string;
  kind: LifecycleEventKind;
  reason: string;
  serviceResult?: string;
  exitCode?: string;
  exitStatus?: string;
  invocationId?: string;
  occurredAt: string;
  decision: LifecycleEventDecision;
  targetCount: number;
  deliveredCount: number;
  failedCount: number;
  unknownCount: number;
  detail?: string;
}

/** 单目标生命周期提示投递明细。 */
export interface LifecycleNoticeDeliveryRecord {
  id: string;
  eventId: string;
  botId: string;
  channel: string;
  targetKey: string;
  status: LifecycleDeliveryStatus;
  platformMessageId?: string;
  error?: string;
  createdAt: string;
}

export interface LifecycleNoticeDeliveryInput {
  id: string;
  botId: string;
  channel: string;
  targetKey: string;
  status: LifecycleDeliveryStatus;
  platformMessageId?: string;
  error?: string;
  createdAt?: string;
}
