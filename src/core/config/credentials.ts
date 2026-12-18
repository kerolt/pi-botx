import { randomUUID } from "node:crypto";
import { chmod, mkdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { type Static, Type } from "typebox";
import { createParser } from "../contracts/validation.ts";
import { CredentialError } from "./errors.ts";

/** 凭据文件格式版本。 */
export const CREDENTIALS_SCHEMA_VERSION = 1;

/** 凭据引用名，与 Bot 配置中的 `credentialRef` 对应。 */
export const CredentialRefNameSchema = Type.String({
  minLength: 1,
  maxLength: 128,
  pattern: "^[a-z0-9][a-z0-9_-]*$",
});

const CredentialFieldSchema = Type.String({
  minLength: 1,
  maxLength: 64,
  pattern: "^[A-Za-z][A-Za-z0-9_]*$",
});

/** 环境变量引用。解析阶段读取进程环境，缺失时直接报错。 */
export const EnvReferenceSchema = Type.Object(
  {
    env: Type.String({ minLength: 1, maxLength: 128, pattern: "^[A-Za-z_][A-Za-z0-9_]*$" }),
  },
  { additionalProperties: false },
);

export type EnvReference = Static<typeof EnvReferenceSchema>;

/** 单个凭据字段：字面值或环境变量引用。 */
export const CredentialValueSchema = Type.Union([
  Type.String({ minLength: 1, maxLength: 4096 }),
  EnvReferenceSchema,
]);

export type CredentialValue = Static<typeof CredentialValueSchema>;

export const CredentialEntrySchema = Type.Record(CredentialFieldSchema, CredentialValueSchema);

export type CredentialEntry = Static<typeof CredentialEntrySchema>;

/**
 * `credentials.json` 的内容。文件权限必须是 `0600`，
 * 凭据值不写入普通配置、状态库或日志。
 */
export const CredentialsFileSchema = Type.Object(
  {
    schemaVersion: Type.Literal(CREDENTIALS_SCHEMA_VERSION),
    credentials: Type.Record(CredentialRefNameSchema, CredentialEntrySchema),
  },
  { additionalProperties: false },
);

export type CredentialsFile = Static<typeof CredentialsFileSchema>;

export type ResolvedCredentials = Readonly<Record<string, Readonly<Record<string, string>>>>;

export const parseCredentialsFile = createParser(CredentialsFileSchema, "CredentialsFile");

const REQUIRED_MODE = 0o600;

/** 读取凭据文件，先校验权限，再校验内容。 */
export async function readCredentialsFile(path: string): Promise<CredentialsFile> {
  const stats = await stat(path);

  if (!stats.isFile()) {
    throw new CredentialError("凭据路径不是普通文件", path);
  }

  const mode = stats.mode & 0o777;
  if (mode !== REQUIRED_MODE) {
    throw new CredentialError(
      `凭据文件权限必须是 ${formatMode(REQUIRED_MODE)}，当前为 ${formatMode(mode)}`,
      path,
    );
  }

  const text = await readFile(path, "utf8");

  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch (error) {
    throw new CredentialError("凭据文件不是合法 JSON", path, { cause: error });
  }

  try {
    return parseCredentialsFile(data);
  } catch (error) {
    throw new CredentialError("凭据文件校验失败", path, { cause: error });
  }
}

/**
 * 把环境变量引用解析为实际字符串。
 * 引用的变量不存在或为空时抛出 CredentialError。
 */
export function resolveCredentials(
  file: CredentialsFile,
  env: NodeJS.ProcessEnv = process.env,
): ResolvedCredentials {
  const resolved: Record<string, Record<string, string>> = {};

  for (const [ref, entry] of Object.entries(file.credentials)) {
    const fields: Record<string, string> = {};

    for (const [field, value] of Object.entries(entry)) {
      fields[field] = resolveCredentialValue(ref, field, value, env);
    }

    resolved[ref] = fields;
  }

  return resolved;
}

function resolveCredentialValue(
  ref: string,
  field: string,
  value: CredentialValue,
  env: NodeJS.ProcessEnv,
): string {
  if (typeof value === "string") {
    return value;
  }

  const resolved = env[value.env];
  if (resolved === undefined || resolved === "") {
    throw new CredentialError(`凭据 ${ref}.${field} 引用的环境变量 ${value.env} 未设置`);
  }

  return resolved;
}

/** 读取并解析凭据文件，返回可以直接交给渠道适配器的键值。 */
export async function loadCredentials(
  path: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<ResolvedCredentials> {
  const file = await readCredentialsFile(path);
  return resolveCredentials(file, env);
}

/**
 * 写入凭据文件。先写同目录临时文件并设为 `0600`，
 * 再用 `rename` 原子替换目标文件。
 */
export async function writeCredentialsFile(path: string, file: CredentialsFile): Promise<void> {
  const validated = parseCredentialsFile(file);
  const directory = dirname(path);

  await mkdir(directory, { recursive: true, mode: 0o700 });

  const temporaryPath = join(directory, `.credentials.${randomUUID()}.tmp`);
  await writeFile(temporaryPath, `${JSON.stringify(validated, null, 2)}\n`, {
    mode: REQUIRED_MODE,
  });
  await chmod(temporaryPath, REQUIRED_MODE);
  await rename(temporaryPath, path);
}

function formatMode(mode: number): string {
  return mode.toString(8).padStart(4, "0");
}
