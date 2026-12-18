import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type PiImPaths, resolvePiImPaths } from "../../src/core/config/paths.ts";

export interface CliFixture {
  root: string;
  agentDir: string;
  workspace: string;
  paths: PiImPaths;
  evidencePath: string;
  cleanup(): Promise<void>;
}

export interface CliFixtureOptions {
  credentialsMode?: number;
  /** 输入处理延迟，用于制造可观察的执行中任务。 */
  delayMs?: number;
}

/** 在临时目录写入真实 config.json、credentials.json 与人格文件。 */
export async function createCliFixture(options: CliFixtureOptions = {}): Promise<CliFixture> {
  const root = await mkdtemp(join(tmpdir(), "pi-im-cli-"));
  const agentDir = join(root, "agent");
  const workspace = join(root, "workspace");
  const paths = resolvePiImPaths({ PI_CODING_AGENT_DIR: agentDir });
  const evidencePath = join(root, "input-log.jsonl");

  await mkdir(workspace, { recursive: true });
  await mkdir(paths.personasDir, { recursive: true });
  await mkdir(join(agentDir, "extensions"), { recursive: true });

  await writeFile(
    paths.configPath,
    `${JSON.stringify(
      {
        schemaVersion: 1,
        runtime: { maxConcurrentTurns: 2 },
        bots: [
          {
            id: "support-bot",
            name: "支持机器人",
            channel: "feishu",
            credentialRef: "feishu-support",
            personaId: "support-engineer",
            workspace,
            access: {
              admins: ["ou_admin"],
              directUsers: ["ou_user"],
              groups: [],
              commands: { allow: ["/status"] },
              groupTrigger: { requireMention: true, respondToBots: false },
            },
            busyStrategy: "queue",
            enabled: true,
          },
        ],
      },
      null,
      2,
    )}\n`,
    "utf8",
  );

  await writeFile(
    paths.credentialsPath,
    `${JSON.stringify(
      {
        schemaVersion: 1,
        credentials: {
          "feishu-support": { appId: "test-app", appSecret: "test-secret" },
        },
      },
      null,
      2,
    )}\n`,
    "utf8",
  );
  await chmod(paths.credentialsPath, options.credentialsMode ?? 0o600);

  await writeFile(
    join(paths.personasDir, "support-engineer.md"),
    [
      "---",
      "id: support-engineer",
      "name: 支持工程师",
      "description: 回答构建问题",
      "---",
      "",
      "你是负责构建问题的支持工程师。",
      "",
    ].join("\n"),
    "utf8",
  );

  await writeFile(
    join(agentDir, "extensions", "input-probe.ts"),
    `import { appendFile } from "node:fs/promises";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export default function (pi: ExtensionAPI) {
  pi.on("input", async (event) => {
    await appendFile(
      ${JSON.stringify(evidencePath)},
      JSON.stringify({ text: event.text, images: event.images ?? [] }) + "\\n",
    );
    await new Promise((resolve) => setTimeout(resolve, ${options.delayMs ?? 0}));
    return { action: "handled" };
  });
}
`,
    "utf8",
  );

  return {
    root,
    agentDir,
    workspace,
    paths,
    evidencePath,
    async cleanup(): Promise<void> {
      await rm(root, { recursive: true, force: true });
    },
  };
}
