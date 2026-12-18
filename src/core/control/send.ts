import { constants } from "node:fs";
import { access } from "node:fs/promises";
import { basename } from "node:path";
import { type Static, Type } from "typebox";
import type { ChannelCapabilities } from "../contracts/channel.ts";
import type { OutboundMessage } from "../contracts/message.ts";
import type { DeliveryTarget } from "../contracts/target.ts";
import { createParser } from "../contracts/validation.ts";
import { ControlError } from "./errors.ts";

const CHAT_ID = Type.String({ minLength: 1, maxLength: 256 });
const TENANT = Type.String({ minLength: 1, maxLength: 256 });

/** 主动投递的附件。path 必须是绝对路径，name 缺省取文件名。 */
export const SendAttachmentSchema = Type.Object(
  {
    kind: Type.Union([Type.Literal("image"), Type.Literal("file")]),
    path: Type.String({ minLength: 1, maxLength: 4096, pattern: "^/" }),
    name: Type.Optional(Type.String({ minLength: 1, maxLength: 256 })),
  },
  { additionalProperties: false },
);

export type SendAttachment = Static<typeof SendAttachmentSchema>;

const sendCommonProperties = {
  botId: Type.String({ minLength: 1, maxLength: 128 }),
  chatId: CHAT_ID,
  threadId: Type.Optional(Type.String({ minLength: 1, maxLength: 256 })),
  tenantOrDomain: Type.Optional(TENANT),
};

/**
 * `POST /v1/send` 请求体。text 与 attachments 至少提供一个，
 * 附件最多 10 个。
 */
export const SendBodySchema = Type.Union([
  Type.Object(
    {
      ...sendCommonProperties,
      text: Type.String({ minLength: 1, maxLength: 30000 }),
      attachments: Type.Optional(Type.Array(SendAttachmentSchema, { minItems: 1, maxItems: 10 })),
    },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      ...sendCommonProperties,
      text: Type.Optional(Type.String({ minLength: 1, maxLength: 30000 })),
      attachments: Type.Array(SendAttachmentSchema, { minItems: 1, maxItems: 10 }),
    },
    { additionalProperties: false },
  ),
]);

export type SendBody = Static<typeof SendBodySchema>;

export const parseSendBody = createParser(SendBodySchema, "send 请求");

export interface SendResponse {
  messageId: string;
  target: DeliveryTarget;
}

/** 附件必须存在且可读，错误信息附具体路径。 */
export async function assertAttachmentsReadable(
  attachments: readonly SendAttachment[],
): Promise<void> {
  for (const attachment of attachments) {
    try {
      await access(attachment.path, constants.R_OK);
    } catch {
      throw new ControlError(400, `附件不存在或不可读：${attachment.path}`);
    }
  }
}

/** 按内容块构造主动投递消息，文本格式按渠道能力选择。 */
export function buildSendMessage(input: {
  request: SendBody;
  target: DeliveryTarget;
  capabilities: ChannelCapabilities;
}): OutboundMessage {
  const blocks: OutboundMessage["blocks"] = [];

  if (input.request.text !== undefined && input.request.text !== "") {
    blocks.push({
      kind: "text",
      text: input.request.text,
      format: input.capabilities.markdown ? "markdown" : "plain",
    });
  }

  for (const attachment of input.request.attachments ?? []) {
    const source = { kind: "localPath" as const, path: attachment.path };

    if (attachment.kind === "image") {
      blocks.push({ kind: "image", source });
      continue;
    }

    blocks.push({
      kind: "file",
      source,
      name: attachment.name ?? basename(attachment.path),
    });
  }

  return { target: input.target, blocks };
}
