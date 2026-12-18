import { join } from "node:path";
import { readCredentialsFile } from "../core/config/credentials.ts";
import type { PiImPaths } from "../core/config/paths.ts";
import { loadPiImConfigMigrating } from "../core/config/store.ts";
import { loadPersonas } from "../core/persona/loader.ts";
import { PiRuntime } from "../core/runtime/runtime.ts";
import { StateStore } from "../core/state/store.ts";
import type { CliIo } from "./io.ts";
import { printJson } from "./io.ts";

export interface DoctorCheck {
  name: string;
  ok: boolean;
  detail: string;
}

export interface DoctorReport {
  ok: boolean;
  checks: DoctorCheck[];
}

export interface DoctorCommandOptions {
  paths: PiImPaths;
  json: boolean;
  io: CliIo;
}

/** 检查配置、凭据权限、人格与凭据引用、数据库和 Pi 运行时。 */
export async function runDoctor(paths: PiImPaths): Promise<DoctorReport> {
  const checks: DoctorCheck[] = [
    await runCheck("config", async () => {
      const { config, migration } = await loadPiImConfigMigrating(paths.configPath);
      const migrated = migration === undefined ? "" : `，已从 v${migration.fromVersion} 迁移`;

      return `${config.bots.length} 个 Bot，配置版本 v${config.schemaVersion}${migrated}`;
    }),
    await runCheck("credentials", async () => {
      const file = await readCredentialsFile(paths.credentialsPath);

      return `${Object.keys(file.credentials).length} 个凭据引用`;
    }),
    await runCheck("personas", async () => {
      const personas = await loadPersonas(paths.personasDir);

      return `${personas.size} 个人格`;
    }),
    await runCheck("persona-refs", async () => {
      const { config } = await loadPiImConfigMigrating(paths.configPath);
      const personas = await loadPersonas(paths.personasDir);
      const missing = config.bots
        .filter((bot) => !personas.has(bot.personaId))
        .map((bot) => `${bot.id} -> ${bot.personaId}`);

      if (missing.length > 0) {
        throw new Error(`缺失人格引用：${missing.join("，")}`);
      }

      return "全部 Bot 的人格引用存在";
    }),
    await runCheck("credential-refs", async () => {
      const { config } = await loadPiImConfigMigrating(paths.configPath);
      const credentials = await readCredentialsFile(paths.credentialsPath);
      const missing = config.bots
        .filter((bot) => credentials.credentials[bot.credentialRef] === undefined)
        .map((bot) => `${bot.id} -> ${bot.credentialRef}`);

      if (missing.length > 0) {
        throw new Error(`缺失凭据引用：${missing.join("，")}`);
      }

      return "全部 Bot 的凭据引用存在";
    }),
    await runCheck("database", async () => {
      const store = StateStore.open({ path: join(paths.dataDir, "state.db") });

      try {
        const info = store.info();

        return `schema v${info.schemaVersion}，journal ${info.journalMode}`;
      } finally {
        store.close();
      }
    }),
    await runCheck("jobs", async () => {
      const store = StateStore.open({ path: join(paths.dataDir, "state.db") });

      try {
        const counts = store.scheduledJobs.counts();

        return `活动 ${counts.active}，暂停 ${counts.paused}，已完成 ${counts.done}，执行中 ${counts.running}`;
      } finally {
        store.close();
      }
    }),
    await runCheck("pi-runtime", async () => {
      const runtime = await PiRuntime.create({
        agentDir: paths.agentDir,
        sessionDir: join(paths.dataDir, "sessions"),
      });
      const models = runtime.modelRuntime.getModels().length;

      if (models === 0) {
        throw new Error("Pi 模型目录为空");
      }

      return `模型目录包含 ${models} 个模型`;
    }),
  ];

  return { ok: checks.every((check) => check.ok), checks };
}

export async function doctorCommand(options: DoctorCommandOptions): Promise<number> {
  const report = await runDoctor(options.paths);

  if (options.json) {
    printJson(options.io, report);
  } else {
    for (const check of report.checks) {
      options.io.stdout(`[${check.ok ? "ok" : "失败"}] ${check.name}：${check.detail}`);
    }
  }

  return report.ok ? 0 : 1;
}

async function runCheck(name: string, check: () => Promise<string>): Promise<DoctorCheck> {
  try {
    return { name, ok: true, detail: await check() };
  } catch (error) {
    return {
      name,
      ok: false,
      detail: error instanceof Error ? error.message : String(error),
    };
  }
}
