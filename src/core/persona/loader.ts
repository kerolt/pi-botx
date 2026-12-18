import type { Dirent } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { basename, extname, join } from "node:path";
import matter from "gray-matter";
import {
  type PersonaFrontmatter,
  type PersonaPreset,
  parsePersonaFrontmatter,
  parsePersonaPreset,
} from "../domain/persona.ts";
import { PersonaError } from "./errors.ts";

const PERSONA_EXTENSION = ".md";

/** 已加载的人格文件，保留路径用于报错和索引。 */
export interface PersonaFile {
  readonly filePath: string;
  readonly preset: PersonaPreset;
}

/**
 * 把已加载的人格按 ID 建索引。ID 重复视为配置错误，
 * 错误信息同时给出两个文件的路径。
 */
export function indexPersonas(files: readonly PersonaFile[]): Map<string, PersonaPreset> {
  const presets = new Map<string, PersonaPreset>();
  const origins = new Map<string, string>();

  for (const { filePath, preset } of files) {
    const existing = origins.get(preset.id);

    if (existing !== undefined) {
      throw new PersonaError(filePath, `ID ${preset.id} 与 ${existing} 重复`);
    }

    origins.set(preset.id, filePath);
    presets.set(preset.id, preset);
  }

  return presets;
}

/**
 * 读取单个人格文件。Frontmatter 提供 ID、名称和说明，正文是系统提示。
 * 文件名必须与 Frontmatter ID 一致，正文不能为空。
 */
export async function loadPersonaFile(filePath: string): Promise<PersonaPreset> {
  const preset = await readPersonaDefinition(filePath);
  const fileId = basename(filePath, extname(filePath));
  if (preset.id !== fileId) {
    throw new PersonaError(filePath, `Frontmatter ID ${preset.id} 与文件名 ${fileId} 不一致`);
  }

  return preset;
}

/** 读取任意路径中的人格定义，供 CLI 导入。 */
export async function readPersonaDefinition(filePath: string): Promise<PersonaPreset> {
  const raw = await readFile(filePath, "utf8");
  const document = parseDocument(filePath, raw);
  const frontmatter = parseFrontmatter(filePath, document.data);
  const systemPrompt = document.content.trim();
  if (systemPrompt === "") {
    throw new PersonaError(filePath, "正文为空");
  }

  try {
    return parsePersonaPreset({ ...frontmatter, systemPrompt });
  } catch (error) {
    throw new PersonaError(filePath, "内容不符合 PersonaPreset", { cause: error });
  }
}

/**
 * 读取人格目录中的全部 `.md` 文件，按文件名排序。
 * 目录不存在时返回空集合，ID 重复或任一文件解析失败直接报错。
 */
export async function loadPersonas(personasDir: string): Promise<Map<string, PersonaPreset>> {
  const files = await listPersonaFiles(personasDir);
  const loaded: PersonaFile[] = [];

  for (const filePath of files) {
    loaded.push({ filePath, preset: await loadPersonaFile(filePath) });
  }

  return indexPersonas(loaded);
}

async function listPersonaFiles(personasDir: string): Promise<string[]> {
  let entries: Dirent[];

  try {
    entries = await readdir(personasDir, { withFileTypes: true });
  } catch (error) {
    if (isMissingPath(error)) {
      return [];
    }
    throw error;
  }

  return entries
    .filter((entry) => entry.isFile() && entry.name.endsWith(PERSONA_EXTENSION))
    .map((entry) => join(personasDir, entry.name))
    .sort();
}

function parseDocument(filePath: string, raw: string): { data: unknown; content: string } {
  try {
    // 传入选项同时关闭 gray-matter 的内部缓存，保证同一内容每次解析结果一致。
    const parsed = matter(raw, {
      language: "yaml",
      engines: {
        javascript: () => {
          throw new Error("人格 Frontmatter 只接受数据字段");
        },
      },
    });
    return { data: parsed.data, content: parsed.content };
  } catch (error) {
    throw new PersonaError(filePath, "Frontmatter 解析失败", { cause: error });
  }
}

function parseFrontmatter(filePath: string, data: unknown): PersonaFrontmatter {
  try {
    return parsePersonaFrontmatter(data);
  } catch (error) {
    throw new PersonaError(filePath, "Frontmatter 不符合 PersonaFrontmatter", { cause: error });
  }
}

function isMissingPath(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT";
}
