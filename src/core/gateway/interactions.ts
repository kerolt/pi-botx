import {
  type InteractionAnswer,
  type InteractionAnswerOutcome,
  type InteractionInput,
  type InteractionRequest,
  type InteractionResponse,
  parseInteractionAnswer,
  parseInteractionRequest,
} from "../contracts/interaction.ts";
import type { InboundMessage } from "../contracts/message.ts";
import { deliveryTargetKey } from "../contracts/target.ts";
import type { Bot } from "../domain/bot.ts";
import type { InteractionSettledReason } from "../runtime/events.ts";
import type { SessionHandle } from "../runtime/session-handle.ts";
import type { StateStore } from "../state/store.ts";
import type { InteractionRecord } from "../state/types.ts";
import { GatewayError } from "./errors.ts";
import type { GatewayEvent } from "./events.ts";

/** 解析回答失败时的提示，不消费请求。 */
export interface InteractionAnswerResult {
  requestId: string;
  /** 等待回答的回合；请求不在回合内产生时为空字符串。 */
  turnId: string;
  answered: boolean;
}

export interface InteractionCoordinatorOptions {
  state: StateStore;
  resolveHandle: (targetKey: string) => SessionHandle | undefined;
  /** Bot 配置，卡片回答时校验操作者权限。 */
  bots: ReadonlyMap<string, Bot>;
  emit: (event: GatewayEvent) => void;
  /** 可注入时钟，测试用来构造已到期的请求。 */
  now?: () => number;
}

interface RequestContext {
  botId: string;
  targetKey: string;
  /** 提问所在会话类型，回答鉴权时使用。 */
  conversationType?: string;
  turnId?: string;
  replyToMessageId?: string;
}

/**
 * 交互请求协调：把 Pi 扩展的请求落库并转成聊天提问，
 * 到期时标记过期，收到回答时解析并结算。
 */
export class InteractionCoordinator {
  readonly #state: StateStore;
  readonly #resolveHandle: (targetKey: string) => SessionHandle | undefined;
  readonly #bots: ReadonlyMap<string, Bot>;
  readonly #emit: (event: GatewayEvent) => void;
  readonly #now: () => number;
  readonly #timers = new Map<string, NodeJS.Timeout>();

  constructor(options: InteractionCoordinatorOptions) {
    this.#state = options.state;
    this.#resolveHandle = options.resolveHandle;
    this.#bots = options.bots;
    this.#emit = options.emit;
    this.#now = options.now ?? Date.now;
  }

  /** 运行时请求事件：先取消同目标键的旧请求，再落库、发提问并挂到期定时器。 */
  onRequest(
    context: RequestContext,
    handle: SessionHandle,
    event: {
      requestId: string;
      prompt: string;
      input: InteractionInput;
      expiresAt: string;
    },
  ): void {
    this.#cancelStale(context.targetKey, handle);

    const target = this.#targetOf(context.targetKey);

    if (target === undefined) {
      throw new GatewayError(`交互请求缺少会话绑定：${context.targetKey}`);
    }

    const request = parseInteractionRequest({
      kind: "interaction",
      requestId: event.requestId,
      prompt: event.prompt,
      input: event.input,
      expiresAt: event.expiresAt,
      botId: context.botId,
      target,
      createdAt: new Date(this.#now()).toISOString(),
    });

    this.#state.interactions.create({
      requestId: request.requestId,
      botId: request.botId,
      targetKey: context.targetKey,
      ...(context.turnId === undefined ? {} : { turnId: context.turnId }),
      ...(context.conversationType === undefined
        ? {}
        : { conversationType: context.conversationType }),
      requestJson: JSON.stringify(request),
      createdAt: request.createdAt,
    });

    this.#scheduleExpiry(request);
    this.#emit({
      type: "interaction_request",
      botId: request.botId,
      targetKey: context.targetKey,
      target,
      request,
      text: formatRequestText(request),
      ...(context.turnId === undefined ? {} : { turnId: context.turnId }),
      ...(context.replyToMessageId === undefined
        ? {}
        : { replyToMessageId: context.replyToMessageId }),
    });
  }

  /** 运行时结算事件：把状态写回状态库，过期时补一条提示。 */
  onSettled(
    context: RequestContext,
    event: {
      requestId: string;
      response: InteractionResponse;
      reason: InteractionSettledReason;
    },
  ): void {
    const record = this.#state.interactions.find(event.requestId);

    if (record === undefined || record.state !== "pending") {
      this.#clearTimer(event.requestId);
      return;
    }

    const request = parseRequest(record);
    const state = finalStateOf(event.reason);

    this.#clearTimer(event.requestId);
    this.#state.interactions.settleIfPending(event.requestId, state);

    if (state === "expired") {
      this.#emitNoticeFor(request, `提问已过期：${request.prompt}\n需要时请重新发起。`, context);
    }
  }

  /**
   * 把入站消息当作回答处理。解析失败只回提示，不结算请求；
   * 解析成功先写状态库，再结算扩展侧的等待。
   */
  answer(message: InboundMessage): InteractionAnswerResult {
    const targetKey = deliveryTargetKey(message.target);
    const record = this.#state.interactions.findPending(targetKey);

    if (record === undefined) {
      throw new GatewayError(`目标没有等待中的交互请求：${targetKey}`);
    }

    const request = parseRequest(record);
    const parsed = parseAnswer(request, messageText(message));

    if (parsed.kind === "invalid") {
      this.#emitNoticeFor(request, parsed.message, {
        botId: record.botId,
        targetKey,
        ...(message.messageId === undefined ? {} : { replyToMessageId: message.messageId }),
      });

      return {
        requestId: record.requestId,
        turnId: record.turnId ?? "",
        answered: false,
      };
    }

    const handle = this.#resolveHandle(targetKey);

    if (handle === undefined) {
      throw new GatewayError(`交互回答找不到会话：${targetKey}`);
    }

    const answer: InteractionAnswer = parseInteractionAnswer({
      requestId: record.requestId,
      answeredBy: message.sender,
      response: parsed.response,
      answeredAt: new Date(this.#now()).toISOString(),
    });

    // 先落库再结算扩展侧，保证状态与回答一致。
    this.#state.interactions.settle(record.requestId, "answered", JSON.stringify(answer));
    this.#clearTimer(record.requestId);
    handle.answerInteraction(record.requestId, parsed.response);

    this.#emitNoticeFor(request, confirmationText(parsed.response), {
      botId: record.botId,
      targetKey,
      ...(message.messageId === undefined ? {} : { replyToMessageId: message.messageId }),
    });

    return { requestId: record.requestId, turnId: record.turnId ?? "", answered: true };
  }

  /**
   * 卡片按钮回答：校验请求、回答内容与操作者权限后结算；
   * 拒绝路径返回原因，不抛异常，也不两次结算。
   */
  answerInteraction(answer: InteractionAnswer): InteractionAnswerOutcome {
    const record = this.#state.interactions.find(answer.requestId);

    if (record === undefined) {
      return {
        kind: "rejected",
        requestId: answer.requestId,
        reason: "请求不存在或已处理",
      };
    }

    const request = parseRequest(record);
    const prompt = request.prompt;

    if (record.state !== "pending") {
      return {
        kind: "rejected",
        requestId: record.requestId,
        prompt,
        reason: `请求已经${stateText(record.state)}，不会重复结算`,
      };
    }

    const contentProblem = responseProblem(request, answer.response);

    if (contentProblem !== undefined) {
      return { kind: "rejected", requestId: record.requestId, prompt, reason: contentProblem };
    }

    const bot = this.#bots.get(record.botId);

    if (bot === undefined) {
      throw new GatewayError(`Bot 不存在：${record.botId}`);
    }

    const accessProblem = answerAccessProblem(bot, record, request, answer);

    if (accessProblem !== undefined) {
      return { kind: "rejected", requestId: record.requestId, prompt, reason: accessProblem };
    }

    const handle = this.#resolveHandle(record.targetKey);

    if (handle === undefined) {
      throw new GatewayError(`交互回答找不到会话：${record.targetKey}`);
    }

    // 先落库再结算扩展侧，保证状态与回答一致。
    this.#state.interactions.settle(record.requestId, "answered", JSON.stringify(answer));
    this.#clearTimer(record.requestId);
    handle.answerInteraction(record.requestId, answer.response);

    return {
      kind: "answered",
      requestId: record.requestId,
      prompt,
      summary: summaryText(request.input, answer.response),
    };
  }

  /** 网关停止：取消全部等待中的请求，状态库与扩展侧同时结算。 */
  cancelAll(reason: string): number {
    let cancelled = 0;

    for (const record of this.#state.interactions.listPending()) {
      this.#settleCancelled(record, reason);
      cancelled += 1;
    }

    return cancelled;
  }

  #cancelStale(targetKey: string, handle: SessionHandle): void {
    for (const record of this.#state.interactions.cancelPending(targetKey)) {
      this.#clearTimer(record.requestId);
      handle.settleInteractionIfPending(
        record.requestId,
        { kind: "cancelled", reason: "被新的请求取代" },
        "cancelled",
      );
    }
  }

  #settleCancelled(record: InteractionRecord, reason: string): void {
    this.#clearTimer(record.requestId);
    this.#state.interactions.settleIfPending(record.requestId, "cancelled");
    this.#resolveHandle(record.targetKey)?.settleInteractionIfPending(
      record.requestId,
      { kind: "cancelled", reason },
      "cancelled",
    );
  }

  #scheduleExpiry(request: InteractionRequest): void {
    if (request.expiresAt === undefined) {
      return;
    }

    const delay = Math.max(0, Date.parse(request.expiresAt) - this.#now());
    const timer = setTimeout(() => {
      this.#timers.delete(request.requestId);
      this.#expire(request.requestId);
    }, delay);
    timer.unref();
    this.#timers.set(request.requestId, timer);
  }

  #expire(requestId: string): void {
    const record = this.#state.interactions.find(requestId);

    if (record === undefined || record.state !== "pending") {
      return;
    }

    const request = parseRequest(record);
    const settled = this.#state.interactions.settleIfPending(requestId, "expired");

    if (settled === undefined) {
      return;
    }

    this.#resolveHandle(record.targetKey)?.settleInteractionIfPending(
      requestId,
      { kind: "cancelled", reason: "请求超时" },
      "expired",
    );

    this.#emitNoticeFor(request, `提问已过期：${request.prompt}\n需要时请重新发起。`, {
      botId: record.botId,
      targetKey: record.targetKey,
    });
  }

  #clearTimer(requestId: string): void {
    const timer = this.#timers.get(requestId);

    if (timer !== undefined) {
      clearTimeout(timer);
      this.#timers.delete(requestId);
    }
  }

  #targetOf(targetKey: string) {
    const binding = this.#state.bindings.findByTargetKey(targetKey);

    if (binding === undefined) {
      return undefined;
    }

    return {
      botId: binding.botId,
      channel: binding.channel,
      tenantOrDomain: binding.tenantOrDomain,
      chatId: binding.chatId,
      ...(binding.threadId === undefined ? {} : { threadId: binding.threadId }),
    };
  }

  #emitNoticeFor(request: InteractionRequest, text: string, context: RequestContext): void {
    this.#emit({
      type: "notice",
      botId: request.botId,
      targetKey: deliveryTargetKey(request.target),
      target: request.target,
      content: { kind: "text", text },
      ...(context.turnId === undefined ? {} : { turnId: context.turnId }),
      ...(context.replyToMessageId === undefined
        ? {}
        : { replyToMessageId: context.replyToMessageId }),
    });
  }
}

const APPROVE_WORDS = new Set(["是", "确认", "yes", "y"]);
const REJECT_WORDS = new Set(["否", "取消", "no", "n"]);

type ParsedAnswer =
  | { kind: "ok"; response: InteractionResponse }
  | { kind: "invalid"; message: string };

function parseAnswer(request: InteractionRequest, text: string): ParsedAnswer {
  const trimmed = text.trim();

  if (trimmed === "") {
    return { kind: "invalid", message: usageText(request) };
  }

  switch (request.input.kind) {
    case "confirm": {
      const lowered = trimmed.toLowerCase();

      if (APPROVE_WORDS.has(lowered)) {
        return { kind: "ok", response: { kind: "confirm", approved: true } };
      }

      if (REJECT_WORDS.has(lowered)) {
        return { kind: "ok", response: { kind: "confirm", approved: false } };
      }

      return { kind: "invalid", message: `请回复 是 或 否。\n${request.prompt}` };
    }
    case "select": {
      const tokens = trimmed.split(/[,，、\s]+/).filter((token) => token !== "");
      const optionIds: string[] = [];

      for (const token of tokens) {
        const index = /^\d+$/.test(token) ? Number(token) : undefined;
        const option =
          index === undefined
            ? request.input.options.find((candidate) => candidate.id === token)
            : request.input.options[index - 1];

        if (option === undefined) {
          return { kind: "invalid", message: usageText(request) };
        }

        optionIds.push(option.id);
      }

      if (optionIds.length === 0) {
        return { kind: "invalid", message: usageText(request) };
      }

      if (request.input.multiple !== true && optionIds.length > 1) {
        return { kind: "invalid", message: `这是一次单选。\n${usageText(request)}` };
      }

      return { kind: "ok", response: { kind: "select", optionIds: [...new Set(optionIds)] } };
    }
    case "text": {
      const limit = request.input.maxLength;

      if (limit !== undefined && text.length > limit) {
        return { kind: "invalid", message: `回答超过 ${limit} 字，请缩短后重发。` };
      }

      return { kind: "ok", response: { kind: "text", text } };
    }
  }
}

function usageText(request: InteractionRequest): string {
  switch (request.input.kind) {
    case "confirm":
      return `请回复 是 或 否。\n${request.prompt}`;
    case "select": {
      const options = request.input.options.map((option, index) => `${index + 1}. ${option.label}`);
      const multiple = request.input.multiple === true ? "（可多选，用逗号分隔）" : "";

      return [request.prompt, ...options, `请回复序号或选项 ID${multiple}。`].join("\n");
    }
    case "text":
      return `请直接回复文字内容。\n${request.prompt}`;
  }
}

function formatRequestText(request: InteractionRequest): string {
  const lines = ["需要你回答：", request.prompt];

  if (request.input.kind === "select") {
    for (const [index, option] of request.input.options.entries()) {
      const description = option.description === undefined ? "" : ` — ${option.description}`;
      lines.push(`${index + 1}. ${option.label}${description}`);
    }
  }

  lines.push(answerHint(request.input));

  if (request.expiresAt !== undefined) {
    lines.push(`有效期至 ${request.expiresAt}。`);
  }

  return lines.join("\n");
}

function answerHint(input: InteractionInput): string {
  switch (input.kind) {
    case "confirm":
      return "请回复 是 或 否。";
    case "select":
      return input.multiple === true
        ? "请回复序号或选项 ID，多个用逗号分隔。"
        : "请回复序号或选项 ID。";
    case "text":
      return input.maxLength === undefined
        ? "请直接回复文字内容。"
        : `请直接回复文字内容，最多 ${input.maxLength} 字。`;
  }
}

/** 解析状态库中保存的请求 JSON。 */
function parseRequest(record: InteractionRecord): InteractionRequest {
  return parseInteractionRequest(JSON.parse(record.requestJson));
}

function finalStateOf(reason: InteractionSettledReason): "answered" | "cancelled" | "expired" {
  switch (reason) {
    case "answered":
      return "answered";
    case "expired":
      return "expired";
    case "cancelled":
      return "cancelled";
  }
}

function confirmationText(response: InteractionResponse): string {
  switch (response.kind) {
    case "confirm":
      return response.approved ? "已记录：是。" : "已记录：否。";
    case "select":
      return "已记录你的选择。";
    case "text":
      return "已记录你的回答。";
    case "cancelled":
      return "已取消。";
  }
}

function messageText(message: InboundMessage): string {
  return message.blocks
    .filter((block) => block.kind === "text")
    .map((block) => (block.kind === "text" ? block.text : ""))
    .join("\n");
}

/** 回答内容与请求是否一致：类型、选项归属、单选数量、文本长度。 */
function responseProblem(
  request: InteractionRequest,
  response: InteractionResponse,
): string | undefined {
  if (response.kind !== request.input.kind) {
    return `回答类型与请求不一致：需要 ${kindLabel(request.input.kind)}`;
  }

  switch (response.kind) {
    case "confirm":
      return undefined;
    case "select": {
      const input = request.input;
      const options = input.kind === "select" ? input.options : [];
      const allowed = new Set(options.map((option) => option.id));
      const unknown = response.optionIds.filter((id) => !allowed.has(id));

      if (unknown.length > 0) {
        return `选项不属于该请求：${unknown.join("，")}`;
      }

      if (new Set(response.optionIds).size !== response.optionIds.length) {
        return "选项重复";
      }

      const multiple = input.kind === "select" && input.multiple === true;

      if (!multiple && response.optionIds.length !== 1) {
        return "这是单选，只能提交一个选项";
      }

      return undefined;
    }
    case "text": {
      const maxLength = request.input.kind === "text" ? request.input.maxLength : undefined;

      if (response.text.trim() === "") {
        return "回答不能为空";
      }

      if (maxLength !== undefined && response.text.length > maxLength) {
        return `回答超过 ${maxLength} 字`;
      }

      return undefined;
    }
  }
}

/** 卡片操作者按 Bot 访问策略校验；交互回答不要求 @机器人。 */
function answerAccessProblem(
  bot: Bot,
  record: InteractionRecord,
  request: InteractionRequest,
  answer: InteractionAnswer,
): string | undefined {
  const actor = answer.answeredBy;

  if (actor.isBot && !bot.access.groupTrigger.respondToBots) {
    return `未允许响应 Bot 消息：${actor.id}`;
  }

  if (bot.access.admins.includes(actor.id)) {
    return undefined;
  }

  if (record.conversationType === "direct") {
    return bot.access.directUsers.includes(actor.id)
      ? undefined
      : `私聊用户不在白名单：${actor.id}`;
  }

  return bot.access.groups.includes(request.target.chatId)
    ? undefined
    : `群聊不在白名单：${request.target.chatId}`;
}

function kindLabel(kind: InteractionInput["kind"]): string {
  switch (kind) {
    case "confirm":
      return "确认";
    case "select":
      return "选择";
    case "text":
      return "文字回答";
  }
}

function stateText(state: InteractionRecord["state"]): string {
  switch (state) {
    case "answered":
      return "处理";
    case "cancelled":
      return "取消";
    case "expired":
      return "过期";
    case "pending":
      return "等待";
  }
}

function summaryText(input: InteractionInput, response: InteractionResponse): string {
  switch (response.kind) {
    case "confirm":
      return response.approved ? "已记录：是" : "已记录：否";
    case "select": {
      const options = input.kind === "select" ? input.options : [];
      const labels = response.optionIds.map(
        (id) => options.find((option) => option.id === id)?.label ?? id,
      );

      return `已选择：${labels.join("、")}`;
    }
    case "text":
      return `已记录：${response.text}`;
    case "cancelled":
      return "提问已取消";
  }
}
