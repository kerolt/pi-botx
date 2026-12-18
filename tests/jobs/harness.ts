import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ResolvedJobsConfig } from "../../src/core/config/schema.ts";
import type {
  ChannelAdapter,
  ChannelCapabilities,
  DeliveryReceipt,
  OutboundMessage,
} from "../../src/core/contracts/index.ts";
import type { Bot } from "../../src/core/domain/bot.ts";
import type { PersonaPreset } from "../../src/core/domain/persona.ts";
import { JobRunner } from "../../src/core/jobs/runner.ts";
import { ScheduleService } from "../../src/core/jobs/service.ts";
import { PiRuntime } from "../../src/core/runtime/runtime.ts";
import { StateStore } from "../../src/core/state/store.ts";

export const JOB_BOT_ID = "support-bot";
export const JOB_ADMIN = "ou_admin";
export const JOB_USER = "ou_user";
export const JOB_CHAT = "oc_jobs";
export const JOB_THREAD = "omt_jobs";
export const JOB_TENANT = "tenant-jobs";
export const BASE_TIME = "2026-12-10T00:00:00.000Z";

export const capabilities: ChannelCapabilities = {
  channel: "feishu",
  threads: true,
  streaming: false,
  markdown: true,
  cards: true,
  media: { image: true, file: true },
  interactions: ["confirm", "select", "text"],
};

export interface RecordingAdapter extends ChannelAdapter {
  readonly sent: OutboundMessage[];
  /** 每次发送前取一个回执，队列为空时返回 delivered。 */
  receipts: DeliveryReceipt[];
}

/** 记录发送内容的测试适配器。回执由测试逐条提供。 */
export function createRecordingAdapter(): RecordingAdapter {
  const sent: OutboundMessage[] = [];
  const adapter: RecordingAdapter = {
    capabilities,
    sent,
    receipts: [],
    start: async () => {},
    stop: async () => {},
    status: () => ({ state: "connected", updatedAt: new Date().toISOString() }),
    send: async (message) => {
      sent.push(message);
      const receipt = adapter.receipts.shift();

      if (receipt !== undefined) {
        return receipt;
      }

      return {
        id: `receipt-${sent.length}`,
        target: message.target,
        status: "delivered",
        platformMessageId: `om_${sent.length}`,
        createdAt: new Date().toISOString(),
      };
    },
  };

  return adapter;
}

export const persona: PersonaPreset = {
  id: "support-engineer",
  name: "支持工程师",
  systemPrompt: "你是负责构建问题的支持工程师，回答保持简洁。",
};

export function jobBot(workspace: string, overrides: Partial<Bot> = {}): Bot {
  return {
    id: JOB_BOT_ID,
    name: "定时任务机器人",
    channel: "feishu",
    credentialRef: "feishu-support",
    personaId: persona.id,
    workspace,
    access: {
      admins: [JOB_ADMIN],
      directUsers: [JOB_USER, JOB_ADMIN],
      groups: [],
      commands: { allow: ["/status", "/job"] },
      groupTrigger: { requireMention: true, respondToBots: false },
    },
    busyStrategy: "queue",
    enabled: true,
    ...overrides,
  };
}

export const defaultJobsConfig: ResolvedJobsConfig = {
  enabled: true,
  maxJobsPerBot: 20,
  minIntervalMinutes: 5,
  defaultTimezone: "UTC",
  catchUpMinutes: 15,
  maxConcurrentRuns: 2,
};

export interface JobsTestEnv {
  root: string;
  agentDir: string;
  workspace: string;
  evidencePath: string;
  state: StateStore;
  runtime: PiRuntime;
  bot: Bot;
  personas: Map<string, PersonaPreset>;
  adapter: RecordingAdapter;
  now: { value: Date };
  config: ResolvedJobsConfig;
  service: ScheduleService;
  runner: JobRunner;
  createRunner(config?: Partial<ResolvedJobsConfig>): JobRunner;
  cleanup(): Promise<void>;
}

export interface JobsTestEnvOptions {
  config?: Partial<ResolvedJobsConfig>;
  bot?: Partial<Bot>;
}

/** 任务测试环境：真实状态库、真实 PiRuntime 与记录发送内容的适配器。 */
export async function createJobsTestEnv(options: JobsTestEnvOptions = {}): Promise<JobsTestEnv> {
  const root = await mkdtemp(join(tmpdir(), "pi-im-jobs-"));
  const agentDir = join(root, "agent");
  const workspace = join(root, "workspace");
  const evidencePath = join(root, "input-log.jsonl");

  await mkdir(join(agentDir, "extensions"), { recursive: true });
  await mkdir(workspace, { recursive: true });
  await writeInputExtension(join(agentDir, "extensions", "jobs-probe.ts"), evidencePath);

  const bot = jobBot(workspace, options.bot ?? {});
  const config: ResolvedJobsConfig = { ...defaultJobsConfig, ...options.config };
  const runtime = await PiRuntime.create({
    agentDir,
    sessionDir: join(root, "data", "sessions"),
  });
  const state = StateStore.open({ path: join(root, "data", "state.db") });
  const adapter = createRecordingAdapter();
  const now = { value: new Date(BASE_TIME) };
  const personas = new Map([[persona.id, persona]]);
  const service = new ScheduleService({
    state,
    config,
    bots: () => new Map([[bot.id, bot]]),
    now: () => now.value,
  });
  const runner = createRunner(config);
  service.setExecutor({ runNow: (jobId) => runner.runNow(jobId) });

  function createRunner(overrides: Partial<ResolvedJobsConfig> = {}): JobRunner {
    return new JobRunner({
      state,
      config: { ...config, ...overrides },
      runtime,
      bots: () => new Map([[bot.id, bot]]),
      personas: () => personas,
      defaultWorkspace: workspace,
      adapterFor: (botId) => (botId === bot.id ? adapter : undefined),
      now: () => now.value,
    });
  }

  return {
    root,
    agentDir,
    workspace,
    evidencePath,
    state,
    runtime,
    bot,
    personas,
    adapter,
    now,
    config,
    service,
    runner,
    createRunner,
    async cleanup() {
      await runner.stop();
      state.close();
      await rm(root, { recursive: true, force: true });
    },
  };
}

/** 扩展把输入写入证据文件并按 handled 结算，不调用模型。 */
async function writeInputExtension(filePath: string, evidencePath: string): Promise<void> {
  await writeFile(
    filePath,
    `import { appendFile } from "node:fs/promises";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export default function (pi: ExtensionAPI) {
  pi.on("input", async (event) => {
    await appendFile(${JSON.stringify(evidencePath)}, JSON.stringify({ text: event.text }) + "\\n");
    return { action: "handled" };
  });
}
`,
    "utf8",
  );
}
