import { readFile } from "node:fs/promises";
import type { InboundMessage } from "../contracts/message.ts";
import type { RuntimeImage } from "../runtime/session-handle.ts";

export interface PromptInput {
  text: string;
  images: RuntimeImage[];
}

const IMAGE_ONLY_TEXT = "请查看随消息发送的图片。";

/**
 * 把入站内容块转换为 Pi 的输入：图片读取为 Base64，
 * 文件以本地路径写入文本，文本块按顺序拼接。
 */
export async function buildPromptInput(message: InboundMessage): Promise<PromptInput> {
  const parts: string[] = [];
  const images: RuntimeImage[] = [];

  for (const block of message.blocks) {
    switch (block.kind) {
      case "text":
        parts.push(block.text);
        break;
      case "file":
        parts.push(formatFileReference(block.name, block.source.path, block.mimeType));
        break;
      case "image": {
        const data = await readFile(block.source.path);
        images.push({
          type: "image",
          mimeType: block.mimeType,
          data: data.toString("base64"),
        });
        break;
      }
    }
  }

  const text = parts.length === 0 ? IMAGE_ONLY_TEXT : parts.join("\n\n");

  return { text, images };
}

function formatFileReference(name: string, path: string, mimeType: string | undefined): string {
  const type = mimeType === undefined ? "" : `，类型 ${mimeType}`;

  return `附件文件：${name}（本地路径：${path}${type}）`;
}
