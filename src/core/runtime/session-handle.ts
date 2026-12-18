import { randomUUID } from "node:crypto";
import type {
  AgentSession,
  ContextUsage,
  ExtensionUIContext,
  ExtensionUIDialogOptions,
} from "@earendil-works/pi-coding-agent";
import type { InteractionInput, InteractionResponse } from "../contracts/interaction.ts";
import { RuntimeError } from "./errors.ts";
import {
  type InteractionSettledReason,
  type NoticeLevel,
  type RuntimeEvent,
  type RuntimeEventListener,
  translateSessionEvent,
} from "./events.ts";
import { type HistoryEntry, readSessionHistory } from "./history.ts";
import { createImUiContext } from "./ui-context.ts";

/** 交互请求的默认有效期：十分钟。 */
export const DEFAULT_INTERACTION_TIMEOUT_MS = 10 * 60 * 1000;

/** 文本交互的最大长度，与 `TextInteractionSchema` 的上限一致。 */
export const TEXT_INPUT_MAX_LENGTH = 4096;

/** 运行时接受的思考等级，与 Pi SDK 的 ThinkingLevel 一致。 */
export type ThinkingLevel = "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";

/** 用户随消息发送的图片，结构与 Pi 的 ImageContent 一致。 */
export interface RuntimeImage {
  type: "image";
  mimeType: string;
  /** Base64 编码的图片数据。 */
  data: string;
}

export interface SessionHandleOptions {
  session: AgentSession;
  botId: string;
  targetKey: string;
  personaId: string;
  /** 任务会话：`ctx.ui` 交互直接按取消结算。 */
  cancelUi?: boolean;
  modelFallbackMessage?: string;
  /** 交互请求的默认有效期，未提供时十分钟。 */
  interactionTimeoutMs?: number;
}

/** 一个等待用户回答的交互请求。 */
interface PendingInteraction {
  readonly requestId: string;
  readonly prompt: string;
  readonly input: InteractionInput;
  readonly expiresAt: string;
  readonly respond: (response: InteractionResponse) => void;
  timer: NodeJS.Timeout | undefined;
}

/**
 * 一个聊天对应的 Pi 会话。每个句柄拥有独立的 AgentSession，
 * 网关按会话串行调用 `submit`，消息拥挤时使用 `steer`。
 */
export class SessionHandle {
  readonly session: AgentSession;
  readonly botId: string;
  readonly targetKey: string;
  readonly personaId: string;
  readonly modelFallbackMessage: string | undefined;
  readonly uiContext: ExtensionUIContext;

  readonly #listeners = new Set<RuntimeEventListener>();
  readonly #pending = new Map<string, PendingInteraction>();
  readonly #interactionTimeoutMs: number;
  readonly #cancelUi: boolean;
  #sessionSubscription: (() => void) | undefined;
  #submitInFlight = false;
  #disposed = false;

  constructor(options: SessionHandleOptions) {
    this.session = options.session;
    this.botId = options.botId;
    this.targetKey = options.targetKey;
    this.personaId = options.personaId;
    this.modelFallbackMessage = options.modelFallbackMessage;
    this.#interactionTimeoutMs = options.interactionTimeoutMs ?? DEFAULT_INTERACTION_TIMEOUT_MS;
    this.#cancelUi = options.cancelUi ?? false;
    this.uiContext = createImUiContext({
      select: (title, choices, opts) => this.#select(title, choices, opts),
      confirm: (title, message, opts) => this.#confirm(title, message, opts),
      input: (title, placeholder, opts) => this.#input(title, placeholder, opts),
      notify: (message, type) => this.#notify(message, type),
      editor: (title, prefill) => this.#input(title, prefill, undefined),
    });
  }

  get sessionId(): string {
    return this.session.sessionManager.getSessionId();
  }

  get sessionFile(): string | undefined {
    return this.session.sessionFile;
  }

  get model(): { provider: string; id: string } | undefined {
    const model = this.session.model;

    return model === undefined ? undefined : { provider: model.provider, id: model.id };
  }

  get thinkingLevel(): ThinkingLevel {
    return this.session.thinkingLevel;
  }

  get isBusy(): boolean {
    return !this.session.isIdle;
  }

  /** 当前上下文占用；尚未产生模型响应时 `tokens` 与 `percent` 为空。 */
  get contextUsage(): ContextUsage | undefined {
    return this.session.getContextUsage();
  }

  get systemPrompt(): string {
    return this.session.systemPrompt;
  }

  /**
   * 当前会话最近若干条消息的摘要。按当前分支与压缩后的上下文读取，
   * 不读取其他分支，也不触发模型调用。
   */
  history(limit: number): HistoryEntry[] {
    this.#assertActive();

    const context = this.session.sessionManager.buildSessionContext();

    return readSessionHistory(context.messages, limit);
  }

  get subscriberCount(): number {
    return this.#listeners.size;
  }

  /** 是否已经订阅底层 AgentSession 的事件。 */
  get isSubscribed(): boolean {
    return this.#sessionSubscription !== undefined;
  }

  /**
   * 订阅转换后的运行时事件。返回取消订阅函数，
   * 最后一个订阅者退出时同时断开 SDK 事件订阅。
   */
  subscribe(listener: RuntimeEventListener): () => void {
    this.#assertActive();
    this.#listeners.add(listener);

    if (this.#sessionSubscription === undefined) {
      this.#sessionSubscription = this.session.subscribe((event) => {
        const runtimeEvent = translateSessionEvent(event);
        if (runtimeEvent === undefined) {
          return;
        }

        for (const current of this.#listeners) {
          current(runtimeEvent);
        }
      });
    }

    return () => {
      if (!this.#listeners.delete(listener)) {
        return;
      }

      if (this.#listeners.size === 0) {
        this.#sessionSubscription?.();
        this.#sessionSubscription = undefined;
      }
    };
  }

  /**
   * 提交一次用户输入，可携带图片。会话忙碌或已有提交在执行时直接拒绝，
   * 由网关决定排队或插话。
   */
  async submit(text: string, images: readonly RuntimeImage[] = []): Promise<void> {
    this.#assertActive();

    if (this.#submitInFlight) {
      throw new RuntimeError(`会话已有提交正在处理：${this.targetKey}`);
    }

    if (!this.session.isIdle) {
      throw new RuntimeError(`会话正在执行，拒绝提交：${this.targetKey}`);
    }

    // 同步置位，保证同一时间只有一个 submit 能穿过忙碌检查。
    this.#submitInFlight = true;

    try {
      if (images.length === 0) {
        await this.session.prompt(text);
        return;
      }

      await this.session.prompt(text, { images: [...images] });
    } finally {
      this.#submitInFlight = false;
    }
  }

  /** 在当前执行过程中插入消息。 */
  async steer(text: string): Promise<void> {
    this.#assertActive();
    await this.session.steer(text);
  }

  async abort(): Promise<void> {
    this.#assertActive();
    await this.session.abort();
  }

  async compact(instructions?: string): Promise<void> {
    this.#assertActive();
    await this.session.compact(instructions);
  }

  /** 切换模型，只影响当前会话，不写入全局默认值。 */
  async setModel(provider: string, id: string): Promise<void> {
    this.#assertActive();

    const model = this.session.modelRuntime.getModel(provider, id);

    if (model === undefined) {
      throw new RuntimeError(`模型不可用：${provider}/${id}`);
    }

    await this.session.setModel(model, { persist: false });
  }

  /** 切换思考等级，只影响当前会话，不写入全局默认值。 */
  setThinkingLevel(level: ThinkingLevel): void {
    this.#assertActive();
    this.session.setThinkingLevel(level, { persist: false });
  }

  /** 等待中的交互请求 ID，按创建顺序。 */
  get pendingInteractions(): string[] {
    return [...this.#pending.keys()];
  }

  /**
   * 用聊天里的回答结算一个等待中的请求。
   * 未知、已结算或回答类型不匹配时直接报错。
   */
  answerInteraction(requestId: string, response: InteractionResponse): void {
    this.#assertActive();

    const pending = this.#pending.get(requestId);

    if (pending === undefined) {
      throw new RuntimeError(`交互请求不存在或已结算：${requestId}`);
    }

    this.#assertResponseKind(pending, response);
    this.#settle(requestId, response, "answered");
  }

  /** 到期或收尾时结算，请求已不在等待中时返回 false。 */
  settleInteractionIfPending(
    requestId: string,
    response: InteractionResponse,
    reason: InteractionSettledReason,
  ): boolean {
    const pending = this.#pending.get(requestId);

    if (pending === undefined) {
      return false;
    }

    if (response.kind !== "cancelled") {
      this.#assertResponseKind(pending, response);
    }

    return this.#settle(requestId, response, reason);
  }

  /** 取消全部等待中的请求，返回取消数量。 */
  cancelInteractions(reason: string): number {
    const requestIds = [...this.#pending.keys()];

    for (const requestId of requestIds) {
      this.#settle(requestId, { kind: "cancelled", reason }, "cancelled");
    }

    return requestIds.length;
  }

  #select(
    title: string,
    choices: readonly string[],
    opts: ExtensionUIDialogOptions | undefined,
  ): Promise<string | undefined> {
    if (choices.length === 0) {
      throw new RuntimeError("select 至少需要一个选项");
    }

    const input: InteractionInput = {
      kind: "select",
      options: choices.map((choice, index) => ({
        id: `option-${index + 1}`,
        label: stripChoiceIndex(choice, index),
      })),
    };
    // 回答要回传扩展传入的原始文本，扩展按行文本匹配选项。
    const choicesById = new Map<string, string>(
      choices.map((choice, index) => [`option-${index + 1}`, choice]),
    );

    return this.#request(title, input, opts, (response) => {
      if (response.kind !== "select") {
        return undefined;
      }

      const [optionId] = response.optionIds;

      return optionId === undefined ? undefined : choicesById.get(optionId);
    });
  }

  #confirm(
    title: string,
    message: string,
    opts: ExtensionUIDialogOptions | undefined,
  ): Promise<boolean> {
    const input: InteractionInput = { kind: "confirm" };

    return this.#request(`${title}\n\n${message}`, input, opts, (response) =>
      response.kind === "confirm" ? response.approved : false,
    );
  }

  #input(
    title: string,
    placeholder: string | undefined,
    opts: ExtensionUIDialogOptions | undefined,
  ): Promise<string | undefined> {
    const input: InteractionInput = {
      kind: "text",
      ...(placeholder === undefined ? {} : { placeholder }),
      maxLength: TEXT_INPUT_MAX_LENGTH,
    };

    return this.#request(title, input, opts, (response) =>
      response.kind === "text" ? response.text : undefined,
    );
  }

  #request<T>(
    prompt: string,
    input: InteractionInput,
    opts: ExtensionUIDialogOptions | undefined,
    toValue: (response: InteractionResponse) => T,
  ): Promise<T> {
    this.#assertActive();

    // 任务会话不能等待用户回答，直接按取消结算。
    if (this.#cancelUi) {
      return Promise.resolve(toValue({ kind: "cancelled", reason: "任务会话不处理交互请求" }));
    }

    const requestId = randomUUID();
    const timeoutMs = opts?.timeout ?? this.#interactionTimeoutMs;
    const expiresAt = new Date(Date.now() + timeoutMs).toISOString();

    return new Promise<T>((resolve) => {
      const pending: PendingInteraction = {
        requestId,
        prompt,
        input,
        expiresAt,
        respond: (response) => resolve(toValue(response)),
        timer: undefined,
      };

      this.#pending.set(requestId, pending);
      pending.timer = setTimeout(() => {
        this.#settle(requestId, { kind: "cancelled", reason: "请求超时" }, "expired");
      }, timeoutMs);
      // 定时器不保持进程存活。
      pending.timer.unref();
      opts?.signal?.addEventListener(
        "abort",
        () => {
          this.#settle(requestId, { kind: "cancelled", reason: "调用方取消" }, "cancelled");
        },
        { once: true },
      );

      this.#emit({ type: "interaction_request", requestId, prompt, input, expiresAt });
    });
  }

  #settle(
    requestId: string,
    response: InteractionResponse,
    reason: InteractionSettledReason,
  ): boolean {
    const pending = this.#pending.get(requestId);

    if (pending === undefined) {
      return false;
    }

    this.#pending.delete(requestId);

    if (pending.timer !== undefined) {
      clearTimeout(pending.timer);
    }

    pending.respond(response);
    this.#emit({ type: "interaction_settled", requestId, response, reason });

    return true;
  }

  #assertResponseKind(pending: PendingInteraction, response: InteractionResponse): void {
    if (response.kind !== pending.input.kind) {
      throw new RuntimeError(
        `回答类型与请求不一致：请求 ${pending.input.kind}，回答 ${response.kind}`,
      );
    }
  }

  #notify(message: string, type: NoticeLevel | undefined): void {
    this.#emit({ type: "notice", message, level: type ?? "info" });
  }

  #emit(event: RuntimeEvent): void {
    for (const listener of this.#listeners) {
      listener(event);
    }
  }

  dispose(): void {
    if (this.#disposed) {
      return;
    }

    // 先把等待中的请求按取消结算，避免扩展侧悬挂。
    this.cancelInteractions("会话已释放");
    this.#disposed = true;
    this.#sessionSubscription?.();
    this.#sessionSubscription = undefined;
    this.#listeners.clear();
    this.session.dispose();
  }

  #assertActive(): void {
    if (this.#disposed) {
      throw new RuntimeError(`会话已释放：${this.targetKey}`);
    }
  }
}

/**
 * 去掉 RPC 对话框传入的序号前缀。扩展会把选项格式化成
 *“1. 标签 — 说明”，卡片与文本提问各自会加序号，保留前缀会重复编号。
 */
function stripChoiceIndex(choice: string, index: number): string {
  const prefix = `${index + 1}. `;

  return choice.startsWith(prefix) ? choice.slice(prefix.length) : choice;
}
