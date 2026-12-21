import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ResolvedCredentials } from "../../src/core/config/credentials.ts";
import { type PiImPaths, resolvePiImPaths } from "../../src/core/config/paths.ts";
import type { PiImConfig } from "../../src/core/config/schema.ts";
import { writePiImConfigAtomic } from "../../src/core/config/store.ts";
import type { InboundMessage } from "../../src/core/contracts/message.ts";
import { deliveryTargetKey } from "../../src/core/contracts/target.ts";
import { renderTextBlock } from "../../src/core/delivery/reply-render.ts";
import type { Bot } from "../../src/core/domain/bot.ts";
import type { PersonaPreset } from "../../src/core/domain/persona.ts";
import type { GatewayEvent } from "../../src/core/gateway/events.ts";
import { Gateway } from "../../src/core/gateway/gateway.ts";
import type { InboundAcceptance, TurnAcceptance } from "../../src/core/gateway/inbound.ts";
import { loadPersonas } from "../../src/core/persona/loader.ts";
import { writePersonaFile } from "../../src/core/persona/store.ts";
import { PiRuntime } from "../../src/core/runtime/runtime.ts";
import { StateStore } from "../../src/core/state/store.ts";

export const SUPPORT_BOT_ID = "support-bot";
export const REVIEW_BOT_ID = "review-bot";
export const ADMIN_ID = "ou_admin";
export const USER_ID = "ou_user";
export const GROUP_ID = "oc_group";

export interface InputEvidence {
  text: string;
  images: Array<{ type: string; mimeType: string; data: string }>;
  at: number;
}

export interface GatewayTestEnv {
  root: string;
  agentDir: string;
  workspace: string;
  statePath: string;
  evidencePath: string;
  interactionPath: string;
  paths: PiImPaths;
  runtime: PiRuntime;
  state: StateStore;
  personas: ReadonlyMap<string, PersonaPreset>;
  bots: Bot[];
  config: PiImConfig;
  credentials: ResolvedCredentials;
}

export interface GatewayTestEnvOptions {
  maxConcurrentTurns?: number;
  delayMs?: number;
  personas?: PersonaPreset[];
  bots?: Bot[];
  /** 写入 config.json 的内容，默认与网关使用的配置一致。 */
  configFile?: PiImConfig;
  /** 不写 config.json，用于测试配置缺失时的行为。 */
  skipConfigFile?: boolean;
  /** 写入 `<agentDir>/models.json` 的内容，在创建 PiRuntime 之前写入。 */
  modelsJson?: unknown;
}

/** 回合回复的展示文本：结构化回复展开为文本，模型输出取增量。 */
export function replyTextOf(events: readonly GatewayEvent[], turnId: string): string {
  const parts: string[] = [];

  for (const event of events) {
    if (event.type === "turn_event" && event.turnId === turnId) {
      if (event.event.type === "text_delta") {
        parts.push(event.event.delta);
      }
    }

    if (event.type === "turn_reply" && event.turnId === turnId) {
      parts.push(renderTextBlock(event.reply, true).text);
    }
  }

  return parts.join("\n");
}

export const defaultPersona: PersonaPreset = {
  id: "support-engineer",
  name: "支持工程师",
  systemPrompt: "你是负责构建问题的支持工程师，回答保持简洁。",
};

export function botFor(workspace: string, id: string, credentialRef: string): Bot {
  return {
    id,
    name: id,
    channel: "feishu",
    credentialRef,
    personaId: defaultPersona.id,
    workspace,
    access: {
      admins: [ADMIN_ID],
      directUsers: [USER_ID, ADMIN_ID],
      groups: [GROUP_ID],
      commands: { allow: ["/status"] },
      groupTrigger: { requireMention: true, respondToBots: false },
    },
    busyStrategy: "queue",
    enabled: true,
  };
}

export function createGateway(
  env: GatewayTestEnv,
  personas: ReadonlyMap<string, PersonaPreset> = env.personas,
): Gateway {
  return new Gateway({
    config: env.config,
    state: env.state,
    runtime: env.runtime,
    personas,
    credentials: env.credentials,
    paths: env.paths,
  });
}

export async function createGatewayTestEnv(
  options: GatewayTestEnvOptions = {},
): Promise<GatewayTestEnv> {
  const root = await mkdtemp(join(tmpdir(), "pi-im-gateway-"));
  const agentDir = join(root, "agent");
  const workspace = join(root, "workspace");
  const evidencePath = join(root, "input-log.jsonl");
  const interactionPath = join(root, "interaction-log.jsonl");
  const statePath = join(root, "state.db");

  await mkdir(agentDir, { recursive: true });
  await mkdir(workspace, { recursive: true });

  await writeInputExtension(
    join(agentDir, "extensions"),
    evidencePath,
    interactionPath,
    options.delayMs ?? 0,
  );

  const paths = resolvePiImPaths({ PI_CODING_AGENT_DIR: agentDir });
  const personaPresets = options.personas ?? [defaultPersona];

  for (const preset of personaPresets) {
    await writePersonaFile(paths.personasDir, preset);
  }

  // 人格从真实文件读回，与运行期加载路径一致。
  const personas = await loadPersonas(paths.personasDir);
  const bots = options.bots ?? [
    botFor(workspace, SUPPORT_BOT_ID, "feishu-support"),
    botFor(workspace, REVIEW_BOT_ID, "feishu-review"),
  ];
  const config: PiImConfig = {
    schemaVersion: 1,
    runtime: { maxConcurrentTurns: options.maxConcurrentTurns ?? 4 },
    bots,
  };

  if (options.skipConfigFile !== true) {
    await writePiImConfigAtomic(paths.configPath, options.configFile ?? config);
  }

  if (options.modelsJson !== undefined) {
    await writeFile(
      join(agentDir, "models.json"),
      `${JSON.stringify(options.modelsJson, null, 2)}\n`,
      {
        mode: 0o600,
      },
    );
  }

  const credentials: ResolvedCredentials = Object.fromEntries(
    bots.map((bot) => [bot.credentialRef, { appId: "test-app", appSecret: "test-secret" }]),
  );
  const runtime = await PiRuntime.create({
    agentDir,
    sessionDir: join(paths.dataDir, "sessions"),
  });
  const state = StateStore.open({ path: statePath });

  return {
    root,
    agentDir,
    workspace,
    statePath,
    evidencePath,
    interactionPath,
    paths,
    runtime,
    state,
    personas,
    bots,
    config,
    credentials,
  };
}

export async function disposeGatewayTestEnv(env: GatewayTestEnv): Promise<void> {
  env.state.close();
  await rm(env.root, { recursive: true, force: true });
}

export function targetKeyOf(message: InboundMessage): string {
  return deliveryTargetKey(message.target);
}

/** 断言入站结果被接受为一个回合，返回带 turnId 的结果。 */
export function requireTurn(acceptance: InboundAcceptance): TurnAcceptance {
  if (!acceptance.accepted || acceptance.kind !== "turn") {
    throw new Error(`入站消息未被接受为回合：${JSON.stringify(acceptance)}`);
  }

  return acceptance;
}

/** 直接写入一条排队任务，用于模拟重启前已经保存的入站消息。 */
export function seedQueuedTurn(env: GatewayTestEnv, message: InboundMessage, turnId: string): void {
  const targetKey = targetKeyOf(message);

  env.state.transaction(() => {
    const inserted = env.state.inboundEvents.insert({
      botId: message.target.botId,
      eventId: message.eventId,
      targetKey,
      receivedAt: message.receivedAt,
    });

    if (!inserted) {
      throw new Error(`事件已存在：${message.eventId}`);
    }

    env.state.turns.enqueue({
      id: turnId,
      botId: message.target.botId,
      eventId: message.eventId,
      targetKey,
      createdAt: message.receivedAt,
      payloadJson: JSON.stringify(message),
    });
  });
}

export async function readEvidence(env: GatewayTestEnv): Promise<InputEvidence[]> {
  const text = await readFile(env.evidencePath, "utf8").catch((error: unknown) => {
    if (typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT") {
      return "";
    }
    throw error;
  });

  return text
    .trim()
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => JSON.parse(line) as InputEvidence);
}

/** 扩展从 `ctx.ui` 对话框拿到的结果。 */
export interface InteractionEvidence {
  kind: "confirm" | "select" | "input";
  value: string | boolean | null;
  at: number;
}

export async function readInteractionEvidence(env: GatewayTestEnv): Promise<InteractionEvidence[]> {
  const text = await readFile(env.interactionPath, "utf8").catch((error: unknown) => {
    if (typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT") {
      return "";
    }
    throw error;
  });

  return text
    .trim()
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => JSON.parse(line) as InteractionEvidence);
}

async function writeInputExtension(
  directory: string,
  evidencePath: string,
  interactionPath: string,
  delayMs: number,
): Promise<void> {
  await mkdir(directory, { recursive: true });

  await writeFile(
    join(directory, "gateway-input-probe.ts"),
    `import { appendFile } from "node:fs/promises";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export default function (pi: ExtensionAPI) {
  pi.on("input", async (event, ctx) => {
    const text = event.text.trim();

    const record = async (kind, value) => {
      await appendFile(
        ${JSON.stringify(interactionPath)},
        JSON.stringify({ kind, value, at: Date.now() }) + "\\n",
      );
    };

    if (text === "confirm-flow" || text === "confirm-short") {
      const options = text === "confirm-short" ? { timeout: 100 } : undefined;
      const approved = await ctx.ui.confirm("部署确认", "是否继续部署？", options);
      await record("confirm", approved);
      return { action: "handled" };
    }

    if (text === "select-flow") {
      const value = await ctx.ui.select("请选择环境", ["开发环境", "生产环境"]);
      await record("select", value ?? null);
      return { action: "handled" };
    }

    if (text === "select-numbered") {
      const value = await ctx.ui.select("请选择环境", [
        "1. 开发环境 — 本地调试",
        "2. 生产环境",
      ]);
      await record("select", value ?? null);
      return { action: "handled" };
    }

    if (text === "input-flow") {
      const value = await ctx.ui.input("请输入名称", "例如 demo");
      await record("input", value ?? null);
      return { action: "handled" };
    }

    if (text === "notify-flow") {
      ctx.ui.notify("这是一条运行时提示", "warning");
      return { action: "handled" };
    }

    await appendFile(
      ${JSON.stringify(evidencePath)},
      JSON.stringify({
        text: event.text,
        images: event.images ?? [],
        at: Date.now(),
      }) + "\\n",
    );
    await new Promise((resolve) => setTimeout(resolve, ${delayMs}));
    return { action: "handled" };
  });
}
`,
    "utf8",
  );
}
