import { type Static, Type } from "typebox";
import { createParser } from "../contracts/validation.ts";
import type { JobDelivery } from "../state/types.ts";
import { ControlError } from "./errors.ts";

const TITLE = Type.String({ minLength: 1, maxLength: 128 });
const BODY = Type.String({ minLength: 1, maxLength: 65536 });
const EXPRESSION = Type.String({ minLength: 1, maxLength: 256 });
const TIMEZONE = Type.String({ minLength: 1, maxLength: 128 });
const MODEL = Type.String({ minLength: 3, maxLength: 256 });
const DELIVERY = Type.Union([Type.Literal("markdown"), Type.Literal("card")]);

/** `POST /v1/jobs` 请求体。目标与内容由操作者显式指定。 */
export const CreateJobBodySchema = Type.Object(
  {
    botId: Type.String({ minLength: 1, maxLength: 128 }),
    chatId: Type.String({ minLength: 1, maxLength: 256 }),
    threadId: Type.Optional(Type.String({ minLength: 1, maxLength: 256 })),
    tenantOrDomain: Type.Optional(Type.String({ minLength: 1, maxLength: 256 })),
    title: TITLE,
    kind: Type.Union([Type.Literal("agent"), Type.Literal("command")]),
    prompt: Type.Optional(BODY),
    command: Type.Optional(BODY),
    model: Type.Optional(MODEL),
    expression: EXPRESSION,
    timezone: Type.Optional(TIMEZONE),
    catchUpMinutes: Type.Optional(Type.Integer({ minimum: 0, maximum: 10080 })),
    delivery: Type.Optional(DELIVERY),
  },
  { additionalProperties: false },
);

export type CreateJobBody = Static<typeof CreateJobBodySchema>;

export const parseCreateJobBody = createParser(CreateJobBodySchema, "创建定时任务请求");

/** `POST /v1/jobs/:id` 请求体。省略的字段保持原值。 */
export const UpdateJobBodySchema = Type.Object(
  {
    title: Type.Optional(TITLE),
    prompt: Type.Optional(BODY),
    command: Type.Optional(BODY),
    model: Type.Optional(Type.Union([MODEL, Type.Null()])),
    expression: Type.Optional(EXPRESSION),
    timezone: Type.Optional(TIMEZONE),
    catchUpMinutes: Type.Optional(
      Type.Union([Type.Integer({ minimum: 0, maximum: 10080 }), Type.Null()]),
    ),
    delivery: Type.Optional(DELIVERY),
  },
  { additionalProperties: false },
);

export type UpdateJobBody = Static<typeof UpdateJobBodySchema>;

export const parseUpdateJobBody = createParser(UpdateJobBodySchema, "修改定时任务请求");

/** 可以修改的任务字段，转换后交给 `ScheduleService`。 */
export interface JobPatch {
  title?: string;
  prompt?: string;
  command?: string;
  model?: { provider: string; id: string } | null;
  expression?: string;
  timezone?: string;
  catchUpMinutes?: number | null;
  delivery?: JobDelivery;
}

export function toJobPatch(body: UpdateJobBody): JobPatch {
  return {
    ...(body.title === undefined ? {} : { title: body.title }),
    ...(body.prompt === undefined ? {} : { prompt: body.prompt }),
    ...(body.command === undefined ? {} : { command: body.command }),
    ...(body.model === undefined
      ? {}
      : { model: body.model === null ? null : parseModel(body.model) }),
    ...(body.expression === undefined ? {} : { expression: body.expression }),
    ...(body.timezone === undefined ? {} : { timezone: body.timezone }),
    ...(body.catchUpMinutes === undefined ? {} : { catchUpMinutes: body.catchUpMinutes }),
    ...(body.delivery === undefined ? {} : { delivery: body.delivery }),
  };
}

/** `provider/id` 转换为模型引用，格式错误按请求错误处理。 */
export function parseModel(value: string): { provider: string; id: string } {
  const separator = value.indexOf("/");

  if (separator <= 0 || separator === value.length - 1) {
    throw new ControlError(400, `模型必须使用 provider/id 形式：${value}`);
  }

  return { provider: value.slice(0, separator), id: value.slice(separator + 1) };
}
