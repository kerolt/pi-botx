import type { ExtensionAPI, ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { type Static, Type } from "typebox";

/** 确认工具名。 */
export const CONFIRM_TOOL_NAME = "pimo-confirm";

/** 标题与正文上限保证拼接后的提问不超过交互块的 4096 字符上限。 */
const TITLE_MAX_LENGTH = 128;
const MESSAGE_MAX_LENGTH = 3900;

export const ConfirmParamsSchema = Type.Object(
  {
    title: Type.String({
      minLength: 1,
      maxLength: TITLE_MAX_LENGTH,
      pattern: "\\S",
      description: "Short heading shown with the confirmation request.",
    }),
    message: Type.String({
      minLength: 1,
      maxLength: MESSAGE_MAX_LENGTH,
      pattern: "\\S",
      description: "What the user is deciding, including the concrete action and its effects.",
    }),
  },
  { additionalProperties: false },
);

export type ConfirmParams = Static<typeof ConfirmParamsSchema>;

/**
 * 内置 ask-user 扩展：集中向模型提供需要用户回答的工具。
 * 确认工具通过 `ctx.ui.confirm` 发起请求，回答经 `SessionHandle` 的等待登记回传。
 * 后续工具在同一扩展工厂内注册，与外部扩展同名的 drop-in 工具应放入独立的内置扩展工厂，
 * 避免 `replaceable` 规则使整个扩展被替换。
 */
export function createAskUserExtension(): ExtensionFactory {
  return (pi: ExtensionAPI) => {
    registerConfirmTool(pi);
  };
}

function registerConfirmTool(pi: ExtensionAPI): void {
  pi.registerTool({
    name: CONFIRM_TOOL_NAME,
    label: "Confirm",
    description:
      "Ask the user to approve or reject an action that needs an explicit yes/no decision before continuing.",
    promptSnippet: "Ask the user to approve or reject a proposed action with a confirmation card",
    promptGuidelines: [
      "Use pimo-confirm when the next step needs the user's explicit approval and the decision is yes or no; put the concrete action and its effects in message.",
      "Proceed with the action only when pimo-confirm reports that the user approved the request; if it was not approved, stop and ask how to continue.",
    ],
    exposure: "model-only",
    parameters: ConfirmParamsSchema,
    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      if (!ctx.hasUI) {
        return confirmResult(
          false,
          "Confirmation is unavailable because the current session has no interactive UI.",
        );
      }

      const approved = await ctx.ui.confirm(
        params.title,
        params.message,
        signal === undefined ? undefined : { signal },
      );

      return confirmResult(approved);
    },
  });
}

/** 确认工具返回给模型的文本与结构化结果。 */
export function confirmResult(approved: boolean, text?: string) {
  return {
    content: [
      {
        type: "text" as const,
        text:
          text ?? (approved ? "User approved the request." : "User did not approve the request."),
      },
    ],
    details: { approved },
  };
}
