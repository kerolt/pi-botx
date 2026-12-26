import type { SQLOutputValue } from "node:sqlite";
import { StateError } from "./errors.ts";
import {
  type InboundEventRecord,
  isTurnState,
  JOB_DELIVERIES,
  JOB_KINDS,
  JOB_RUN_STATES,
  JOB_STATUSES,
  type JobDelivery,
  type JobKind,
  type JobRunState,
  type JobStatus,
  LIFECYCLE_DELIVERY_STATUSES,
  LIFECYCLE_EVENT_DECISIONS,
  LIFECYCLE_EVENT_KINDS,
  type LifecycleDeliveryStatus,
  type LifecycleEventDecision,
  type LifecycleEventKind,
  type LifecycleEventRecord,
  type LifecycleNoticeDeliveryRecord,
  type ScheduledJob,
  type ScheduledJobRun,
  type SessionBinding,
  type Turn,
} from "./types.ts";

export type Row = Record<string, SQLOutputValue>;

export function readString(row: Row, column: string): string {
  const value = row[column];

  if (typeof value !== "string") {
    throw new StateError(`列 ${column} 不是文本`);
  }

  return value;
}

export function readOptionalString(row: Row, column: string): string | undefined {
  const value = row[column];

  if (value === null || value === undefined) {
    return undefined;
  }

  if (typeof value !== "string") {
    throw new StateError(`列 ${column} 不是文本`);
  }

  return value;
}

export function toSessionBinding(row: Row): SessionBinding {
  const threadId = readOptionalString(row, "thread_id");
  const personaDefinition = readOptionalString(row, "persona_definition");

  return {
    targetKey: readString(row, "target_key"),
    botId: readString(row, "bot_id"),
    channel: readString(row, "channel"),
    tenantOrDomain: readString(row, "tenant_or_domain"),
    chatId: readString(row, "chat_id"),
    ...(threadId === undefined ? {} : { threadId }),
    sessionFile: readString(row, "session_file"),
    personaId: readString(row, "persona_id"),
    personaSnapshot: readString(row, "persona_snapshot"),
    ...(personaDefinition === undefined ? {} : { personaDefinition }),
    createdAt: readString(row, "created_at"),
    updatedAt: readString(row, "updated_at"),
  };
}

export function toInboundEventRecord(row: Row): InboundEventRecord {
  const conversationType = readOptionalString(row, "conversation_type");

  return {
    botId: readString(row, "bot_id"),
    eventId: readString(row, "event_id"),
    targetKey: readString(row, "target_key"),
    receivedAt: readString(row, "received_at"),
    ...(conversationType === undefined ? {} : { conversationType }),
  };
}

export function toTurn(row: Row): Turn {
  const state = readString(row, "state");
  if (!isTurnState(state)) {
    throw new StateError(`未知的 Turn 状态：${state}`);
  }

  const startedAt = readOptionalString(row, "started_at");
  const finishedAt = readOptionalString(row, "finished_at");
  const error = readOptionalString(row, "error");
  const payloadJson = readOptionalString(row, "payload_json");

  return {
    id: readString(row, "id"),
    botId: readString(row, "bot_id"),
    eventId: readString(row, "event_id"),
    targetKey: readString(row, "target_key"),
    state,
    createdAt: readString(row, "created_at"),
    updatedAt: readString(row, "updated_at"),
    ...(startedAt === undefined ? {} : { startedAt }),
    ...(finishedAt === undefined ? {} : { finishedAt }),
    ...(error === undefined ? {} : { error }),
    ...(payloadJson === undefined ? {} : { payloadJson }),
  };
}

export function toScheduledJob(row: Row): ScheduledJob {
  const kind = readString(row, "kind");
  if (!(JOB_KINDS as readonly string[]).includes(kind)) {
    throw new StateError(`未知的任务类型：${kind}`);
  }

  const status = readString(row, "status");
  if (!(JOB_STATUSES as readonly string[]).includes(status)) {
    throw new StateError(`未知的任务状态：${status}`);
  }

  const delivery = readString(row, "delivery");
  if (!(JOB_DELIVERIES as readonly string[]).includes(delivery)) {
    throw new StateError(`未知的投递形式：${delivery}`);
  }

  const threadId = readOptionalString(row, "thread_id");
  const prompt = readOptionalString(row, "prompt");
  const command = readOptionalString(row, "command");
  const model = readOptionalString(row, "model");
  const catchUpMinutes = readOptionalNumber(row, "catch_up_minutes");
  const nextRunAt = readOptionalString(row, "next_run_at");
  const lastRunAt = readOptionalString(row, "last_run_at");

  return {
    id: readString(row, "id"),
    botId: readString(row, "bot_id"),
    channel: readString(row, "channel"),
    tenantOrDomain: readString(row, "tenant_or_domain"),
    chatId: readString(row, "chat_id"),
    ...(threadId === undefined ? {} : { threadId }),
    creatorId: readString(row, "creator_id"),
    creatorName: readString(row, "creator_name"),
    title: readString(row, "title"),
    kind: kind as JobKind,
    ...(prompt === undefined ? {} : { prompt }),
    ...(command === undefined ? {} : { command }),
    ...(model === undefined ? {} : { model }),
    expression: readString(row, "expression"),
    timezone: readString(row, "timezone"),
    ...(catchUpMinutes === undefined ? {} : { catchUpMinutes }),
    delivery: delivery as JobDelivery,
    status: status as JobStatus,
    failureCount: readNumber(row, "failure_count"),
    ...(nextRunAt === undefined ? {} : { nextRunAt }),
    ...(lastRunAt === undefined ? {} : { lastRunAt }),
    createdAt: readString(row, "created_at"),
    updatedAt: readString(row, "updated_at"),
  };
}

export function toScheduledJobRun(row: Row): ScheduledJobRun {
  const state = readString(row, "state");
  if (!(JOB_RUN_STATES as readonly string[]).includes(state)) {
    throw new StateError(`未知的运行状态：${state}`);
  }

  const sessionFile = readOptionalString(row, "session_file");
  const messageId = readOptionalString(row, "message_id");
  const error = readOptionalString(row, "error");
  const startedAt = readOptionalString(row, "started_at");
  const finishedAt = readOptionalString(row, "finished_at");

  return {
    id: readString(row, "id"),
    jobId: readString(row, "job_id"),
    occurrenceAt: readString(row, "occurrence_at"),
    state: state as JobRunState,
    ...(sessionFile === undefined ? {} : { sessionFile }),
    ...(messageId === undefined ? {} : { messageId }),
    ...(error === undefined ? {} : { error }),
    ...(startedAt === undefined ? {} : { startedAt }),
    ...(finishedAt === undefined ? {} : { finishedAt }),
  };
}

export function readNumber(row: Row, column: string): number {
  const value = row[column];

  if (typeof value !== "number") {
    throw new StateError(`列 ${column} 不是数字`);
  }

  return value;
}

export function readOptionalNumber(row: Row, column: string): number | undefined {
  const value = row[column];

  if (value === null || value === undefined) {
    return undefined;
  }

  if (typeof value !== "number") {
    throw new StateError(`列 ${column} 不是数字`);
  }

  return value;
}

export function toLifecycleEventRecord(row: Row): LifecycleEventRecord {
  const kind = readString(row, "kind");
  if (!(LIFECYCLE_EVENT_KINDS as readonly string[]).includes(kind)) {
    throw new StateError(`未知的生命周期事件类型：${kind}`);
  }

  const decision = readString(row, "decision");
  if (!(LIFECYCLE_EVENT_DECISIONS as readonly string[]).includes(decision)) {
    throw new StateError(`未知的生命周期决策：${decision}`);
  }

  const serviceResult = readOptionalString(row, "service_result");
  const exitCode = readOptionalString(row, "exit_code");
  const exitStatus = readOptionalString(row, "exit_status");
  const invocationId = readOptionalString(row, "invocation_id");
  const detail = readOptionalString(row, "detail");

  return {
    id: readString(row, "id"),
    kind: kind as LifecycleEventKind,
    reason: readString(row, "reason"),
    ...(serviceResult === undefined ? {} : { serviceResult }),
    ...(exitCode === undefined ? {} : { exitCode }),
    ...(exitStatus === undefined ? {} : { exitStatus }),
    ...(invocationId === undefined ? {} : { invocationId }),
    occurredAt: readString(row, "occurred_at"),
    decision: decision as LifecycleEventDecision,
    targetCount: readNumber(row, "target_count"),
    deliveredCount: readNumber(row, "delivered_count"),
    failedCount: readNumber(row, "failed_count"),
    unknownCount: readNumber(row, "unknown_count"),
    ...(detail === undefined ? {} : { detail }),
  };
}

export function toLifecycleNoticeDeliveryRecord(row: Row): LifecycleNoticeDeliveryRecord {
  const status = readString(row, "status");
  if (!(LIFECYCLE_DELIVERY_STATUSES as readonly string[]).includes(status)) {
    throw new StateError(`未知的生命周期投递状态：${status}`);
  }

  const platformMessageId = readOptionalString(row, "platform_message_id");
  const error = readOptionalString(row, "error");

  return {
    id: readString(row, "id"),
    eventId: readString(row, "event_id"),
    botId: readString(row, "bot_id"),
    channel: readString(row, "channel"),
    targetKey: readString(row, "target_key"),
    status: status as LifecycleDeliveryStatus,
    ...(platformMessageId === undefined ? {} : { platformMessageId }),
    ...(error === undefined ? {} : { error }),
    createdAt: readString(row, "created_at"),
  };
}
