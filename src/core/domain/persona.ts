import { type Static, Type } from "typebox";
import { IsoTimestampSchema, PersonaPresetIdSchema } from "../contracts/primitives.ts";
import { createParser } from "../contracts/validation.ts";

/**
 * 人格文件 Frontmatter。文件位于 `dataDir/personas/*.md`，
 * Frontmatter 保存标识信息，正文保存人格系统提示。
 */
export const PersonaFrontmatterSchema = Type.Object(
  {
    id: PersonaPresetIdSchema,
    name: Type.String({ minLength: 1, maxLength: 128 }),
    description: Type.Optional(Type.String({ maxLength: 1024 })),
  },
  { additionalProperties: false },
);

export type PersonaFrontmatter = Static<typeof PersonaFrontmatterSchema>;

/**
 * 机器人人格定义。会话创建时记录内容快照，
 * 修改人格只影响之后新建的 Session。
 */
export const PersonaPresetSchema = Type.Object(
  {
    id: PersonaPresetIdSchema,
    name: Type.String({ minLength: 1, maxLength: 128 }),
    description: Type.Optional(Type.String({ maxLength: 1024 })),
    systemPrompt: Type.String({ minLength: 1, maxLength: 65536 }),
    skills: Type.Optional(
      Type.Array(Type.String({ minLength: 1, maxLength: 256 }), { maxItems: 64 }),
    ),
    tools: Type.Optional(
      Type.Array(Type.String({ minLength: 1, maxLength: 256 }), { maxItems: 64 }),
    ),
    createdAt: Type.Optional(IsoTimestampSchema),
    updatedAt: Type.Optional(IsoTimestampSchema),
  },
  { additionalProperties: false },
);

export type PersonaPreset = Static<typeof PersonaPresetSchema>;

export const parsePersonaPreset = createParser(PersonaPresetSchema, "PersonaPreset");
export const parsePersonaFrontmatter = createParser(PersonaFrontmatterSchema, "PersonaFrontmatter");
