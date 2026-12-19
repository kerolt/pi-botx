import { join } from "node:path";
import { createFeishuChannelFactory } from "../channel/feishu/factory.ts";
import { feishuOnboarding } from "../channel/feishu/onboarding.ts";
import { createFeishuToolkit } from "../channel/feishu/tools/index.ts";
import type { PiImPaths } from "../core/config/paths.ts";
import type {
  ChannelAdapterFactory,
  ChannelOnboarding,
  ChannelToolkitFactory,
} from "../core/contracts/index.ts";

interface ChannelRegistration {
  onboarding: ChannelOnboarding;
  createFactory(paths: PiImPaths): ChannelAdapterFactory;
  toolkit: ChannelToolkitFactory;
}

const CHANNELS: readonly ChannelRegistration[] = [
  {
    onboarding: feishuOnboarding,
    createFactory: (paths) =>
      createFeishuChannelFactory({ mediaDir: join(paths.dataDir, "media") }),
    toolkit: createFeishuToolkit,
  },
];

export function defaultChannelRegistry(
  paths: PiImPaths,
): ReadonlyMap<string, ChannelAdapterFactory> {
  return new Map(CHANNELS.map((entry) => [entry.onboarding.channel, entry.createFactory(paths)]));
}

export function channelOnboardings(): readonly ChannelOnboarding[] {
  return CHANNELS.map((entry) => entry.onboarding);
}

export function defaultChannelToolkits(): ReadonlyMap<string, ChannelToolkitFactory> {
  return new Map(CHANNELS.map((entry) => [entry.onboarding.channel, entry.toolkit]));
}
