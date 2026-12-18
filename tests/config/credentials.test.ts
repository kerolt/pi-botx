import { chmod, readdir, readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  type CredentialsFile,
  loadCredentials,
  readCredentialsFile,
  resolveCredentials,
  writeCredentialsFile,
} from "../../src/core/config/credentials.ts";
import { CredentialError } from "../../src/core/config/errors.ts";
import { createTempDir, removeTempDir } from "./temp.ts";

const credentialsFile = {
  schemaVersion: 1 as const,
  credentials: {
    "feishu-support": {
      appId: "cli_test_app",
      appSecret: { env: "FEISHU_APP_SECRET" },
    },
  },
};

let directory: string;
let credentialsPath: string;

beforeEach(async () => {
  directory = await createTempDir();
  credentialsPath = join(directory, "credentials.json");
});

afterEach(async () => {
  await removeTempDir(directory);
});

async function writeRawCredentials(content: string, mode: number): Promise<void> {
  await writeFile(credentialsPath, content, "utf8");
  await chmod(credentialsPath, mode);
}

describe("writeCredentialsFile", () => {
  it("写入 0600 的凭据文件并可以重新读取", async () => {
    await writeCredentialsFile(credentialsPath, credentialsFile);

    const stats = await stat(credentialsPath);
    expect(stats.mode & 0o777).toBe(0o600);
    await expect(readCredentialsFile(credentialsPath)).resolves.toEqual(credentialsFile);
  });

  it("替换已有文件并保持权限", async () => {
    await writeRawCredentials(JSON.stringify({ schemaVersion: 1, credentials: {} }), 0o644);
    await writeCredentialsFile(credentialsPath, credentialsFile);

    expect((await stat(credentialsPath)).mode & 0o777).toBe(0o600);
    await expect(readCredentialsFile(credentialsPath)).resolves.toEqual(credentialsFile);
  });

  it("不留下临时文件", async () => {
    await writeCredentialsFile(credentialsPath, credentialsFile);

    const entries = await readdir(directory);
    expect(entries.filter((name) => name.endsWith(".tmp"))).toEqual([]);
    expect(entries).toEqual(["credentials.json"]);
  });

  it("写入前先校验内容", async () => {
    // 静态类型保证合法内容，这里故意传入过期版本以验证运行时校验。
    const invalid = { ...credentialsFile, schemaVersion: 2 } as unknown as CredentialsFile;

    await expect(writeCredentialsFile(credentialsPath, invalid)).rejects.toThrow(
      "CredentialsFile 校验失败",
    );
    await expect(stat(credentialsPath)).rejects.toThrow();
  });
});

describe("readCredentialsFile", () => {
  it("拒绝权限不是 0600 的文件", async () => {
    await writeRawCredentials(JSON.stringify(credentialsFile), 0o644);

    await expect(readCredentialsFile(credentialsPath)).rejects.toThrow(
      "凭据文件权限必须是 0600，当前为 0644",
    );
    await expect(readCredentialsFile(credentialsPath)).rejects.toBeInstanceOf(CredentialError);
  });

  it("拒绝目录路径", async () => {
    await expect(readCredentialsFile(directory)).rejects.toThrow("凭据路径不是普通文件");
  });

  it("拒绝语法错误的 JSON", async () => {
    await writeRawCredentials("{ not json }", 0o600);

    await expect(readCredentialsFile(credentialsPath)).rejects.toThrow("凭据文件不是合法 JSON");
  });

  it("拒绝 Schema 不匹配的内容", async () => {
    await writeRawCredentials(
      JSON.stringify({ schemaVersion: 1, credentials: { ref: { token: 42 } } }),
      0o600,
    );

    await expect(readCredentialsFile(credentialsPath)).rejects.toThrow("凭据文件校验失败");
  });

  it("拒绝未知的顶层字段", async () => {
    await writeRawCredentials(JSON.stringify({ ...credentialsFile, extra: true }), 0o600);

    await expect(readCredentialsFile(credentialsPath)).rejects.toThrow("凭据文件校验失败");
  });
});

describe("resolveCredentials", () => {
  it("解析字面值与环境变量引用", () => {
    const resolved = resolveCredentials(credentialsFile, { FEISHU_APP_SECRET: "s3cret" });

    expect(resolved["feishu-support"]).toEqual({
      appId: "cli_test_app",
      appSecret: "s3cret",
    });
  });

  it("环境变量缺失时直接报错", () => {
    expect(() => resolveCredentials(credentialsFile, {})).toThrow(
      "凭据 feishu-support.appSecret 引用的环境变量 FEISHU_APP_SECRET 未设置",
    );
  });

  it("环境变量为空按缺失处理", () => {
    expect(() => resolveCredentials(credentialsFile, { FEISHU_APP_SECRET: "" })).toThrow(
      "feishu-support.appSecret",
    );
  });
});

describe("loadCredentials", () => {
  it("读取文件并解析引用", async () => {
    await writeCredentialsFile(credentialsPath, credentialsFile);

    await expect(
      loadCredentials(credentialsPath, { FEISHU_APP_SECRET: "s3cret" }),
    ).resolves.toEqual({
      "feishu-support": { appId: "cli_test_app", appSecret: "s3cret" },
    });
  });

  it("解析失败时保留原始文件内容", async () => {
    await writeCredentialsFile(credentialsPath, credentialsFile);

    await expect(loadCredentials(credentialsPath, {})).rejects.toThrow("FEISHU_APP_SECRET");

    const raw = await readFile(credentialsPath, "utf8");
    expect(JSON.parse(raw).credentials["feishu-support"].appSecret).toEqual({
      env: "FEISHU_APP_SECRET",
    });
  });
});
