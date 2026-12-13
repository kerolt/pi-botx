import { type NetworkSnapshot, readInterfaceSummary, readNetworkSnapshot } from "./snapshot.js";

/**
 * 网络探测的两级能力。轻量摘要每轮都读，不创建子进程；
 * 完整快照只在摘要变化或到达兜底周期时读取。
 */
export interface NetworkProbe {
  summary(): Promise<string>;
  snapshot(): Promise<NetworkSnapshot>;
}

/** 线上使用的探测实现：摘要来自 `os.networkInterfaces()` 与 `/sys/class/net`。 */
export const systemNetworkProbe: NetworkProbe = {
  summary: readInterfaceSummary,
  snapshot: readNetworkSnapshot,
};
