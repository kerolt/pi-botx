import { type Static, Type } from "typebox";
import { createParser } from "../contracts/validation.ts";

const targetProperties = {
  botId: Type.String({ minLength: 1, maxLength: 128 }),
  chatId: Type.String({ minLength: 1, maxLength: 256 }),
  threadId: Type.Optional(Type.String({ minLength: 1, maxLength: 256 })),
  tenantOrDomain: Type.Optional(Type.String({ minLength: 1, maxLength: 256 })),
};

/** `POST /v1/sessions/bind` 请求体。会话文件必须是绝对路径。 */
export const BindSessionBodySchema = Type.Object(
  {
    ...targetProperties,
    sessionFile: Type.String({ minLength: 1, maxLength: 4096, pattern: "^/" }),
  },
  { additionalProperties: false },
);

export type BindSessionBody = Static<typeof BindSessionBodySchema>;

export const parseBindSessionBody = createParser(BindSessionBodySchema, "session bind 请求");

/** `POST /v1/sessions/unbind` 请求体。 */
export const UnbindSessionBodySchema = Type.Object(targetProperties, {
  additionalProperties: false,
});

export type UnbindSessionBody = Static<typeof UnbindSessionBodySchema>;

export const parseUnbindSessionBody = createParser(UnbindSessionBodySchema, "session unbind 请求");
