import { rm } from "node:fs/promises";
import { join } from "node:path";
import matter from "gray-matter";
import { writeFileAtomic } from "../config/atomic.ts";
import { PersonaPresetIdSchema } from "../contracts/primitives.ts";
import { createParser } from "../contracts/validation.ts";
import { type PersonaPreset, parsePersonaPreset } from "../domain/persona.ts";

const PERSONA_FILE_MODE = 0o600;
const parsePersonaId = createParser(PersonaPresetIdSchema, "PersonaPreset ID");

/** 人格文件路径。文件名始终使用校验后的 ID。 */
export function personaFilePath(personasDir: string, id: string): string {
  return join(personasDir, `${parsePersonaId(id)}.md`);
}

/**
 * 渲染人格 Markdown。Frontmatter 写入 ID、名称与说明，
 * 正文是人格系统提示。
 */
export function renderPersonaMarkdown(preset: PersonaPreset): string {
  const frontmatter = {
    id: preset.id,
    name: preset.name,
    ...(preset.description === undefined ? {} : { description: preset.description }),
  };

  return matter.stringify(`${preset.systemPrompt.trim()}\n`, frontmatter, {
    language: "yaml",
  });
}

/** 原子写入人格文件，权限 `0600`。 */
export async function writePersonaFile(
  personasDir: string,
  preset: PersonaPreset,
): Promise<string> {
  const validated = parsePersonaPreset(preset);
  const target = personaFilePath(personasDir, validated.id);

  await writeFileAtomic(target, renderPersonaMarkdown(validated), PERSONA_FILE_MODE);

  return target;
}

/** 删除人格文件，返回是否实际删除。 */
export async function deletePersonaFile(personasDir: string, id: string): Promise<boolean> {
  const target = personaFilePath(personasDir, id);

  try {
    await rm(target);
    return true;
  } catch (error) {
    if (typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT") {
      return false;
    }

    throw error;
  }
}
