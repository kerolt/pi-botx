import type { PiImPaths } from "../../core/config/paths.ts";
import type { PersonaPreset, PersonaSummary } from "../../core/control/types.ts";
import { controlRequest, isControlUnavailable } from "../client.ts";
import { printJson } from "../io.ts";
import { getPersonaFromDisk, listPersonasFromDisk } from "../offline.ts";
import { type ControlCommandOptions, printFields } from "./common.ts";

export interface PersonaListOptions extends ControlCommandOptions {
  paths: PiImPaths;
}

/** 列出人格。控制服务未运行时读取磁盘配置。 */
export async function personaListCommand(options: PersonaListOptions): Promise<void> {
  const personas = await withFallback(
    () => controlRequest<PersonaSummary[]>(options.socketPath, "/v1/personas"),
    () => listPersonasFromDisk(options.paths),
  );

  if (options.json) {
    printJson(options.io, personas);
    return;
  }

  if (personas.length === 0) {
    options.io.stdout("没有 PersonaPreset");
    return;
  }

  for (const persona of personas) {
    options.io.stdout(`${persona.id}\t${persona.name}\t${persona.description ?? "-"}`);
  }
}

export interface PersonaShowOptions extends PersonaListOptions {
  id: string;
}

export async function personaShowCommand(options: PersonaShowOptions): Promise<void> {
  const persona = await withFallback(
    () =>
      controlRequest<PersonaPreset>(
        options.socketPath,
        `/v1/personas/${encodeURIComponent(options.id)}`,
      ),
    () => getPersonaFromDisk(options.paths, options.id),
  );

  if (options.json) {
    printJson(options.io, persona);
    return;
  }

  printFields(options.io, [
    ["ID", persona.id],
    ["名称", persona.name],
    ["说明", persona.description ?? "-"],
    ["技能", persona.skills === undefined ? "-" : persona.skills.join("，")],
    ["工具", persona.tools === undefined ? "-" : persona.tools.join("，")],
  ]);
  options.io.stdout("");
  options.io.stdout(persona.systemPrompt);
}

async function withFallback<T>(online: () => Promise<T>, offline: () => Promise<T>): Promise<T> {
  try {
    return await online();
  } catch (error) {
    if (!isControlUnavailable(error)) {
      throw error;
    }

    return offline();
  }
}
