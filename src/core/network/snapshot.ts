import { execFile } from "node:child_process";
import { readdir, readFile } from "node:fs/promises";
import { type NetworkInterfaceInfo, networkInterfaces } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

const runFile = promisify(execFile);

/** 默认路由。没有默认路由时两项都是空字符串。 */
export interface DefaultRoute {
  interface: string;
  gateway: string;
}

/**
 * 默认路由与出口地址的快照。切网会改变这些值，
 * 网关据此判断长连接是否需要重建。
 */
export interface NetworkSnapshot {
  interface: string;
  gateway: string;
  /** 出口网卡的 IPv4 地址，按字典序排列。 */
  addresses: string[];
}

/** 可比较的文本形式，用于判断两次快照是否一致。 */
export function snapshotKey(snapshot: NetworkSnapshot): string {
  return `${snapshot.interface}|${snapshot.gateway}|${snapshot.addresses.join(",")}`;
}

/** `ip -j route show default` 的条目，只取用到的字段。 */
interface RawRoute {
  gateway?: string;
  dev?: string;
}

/**
 * 解析 iproute2 的 JSON 输出。多条默认路由时取第一条，
 * `ip` 已按 metric 排序。
 */
export function parseDefaultRoutes(output: string): DefaultRoute {
  const parsed: unknown = JSON.parse(output);

  if (!Array.isArray(parsed)) {
    throw new Error("默认路由输出不是数组");
  }

  for (const entry of parsed) {
    const route = entry as RawRoute;

    if (typeof route.dev === "string" && route.dev !== "") {
      return {
        interface: route.dev,
        gateway: typeof route.gateway === "string" ? route.gateway : "",
      };
    }
  }

  return { interface: "", gateway: "" };
}

/** 一张网卡上的非内部 IPv4 地址，按字典序排列。 */
export function addressesOf(
  interfaces: NodeJS.Dict<NetworkInterfaceInfo[]>,
  name: string,
): string[] {
  const entries = interfaces[name] ?? [];

  return entries
    .filter((entry) => entry.family === "IPv4" && !entry.internal)
    .map((entry) => entry.address)
    .sort();
}

/** 全部非内部 IPv4 地址；没有默认路由时用它们比较网络状态。 */
export function allAddresses(interfaces: NodeJS.Dict<NetworkInterfaceInfo[]>): string[] {
  const addresses: string[] = [];

  for (const name of Object.keys(interfaces)) {
    addresses.push(...addressesOf(interfaces, name));
  }

  return addresses.sort();
}

/**
 * 读取当前默认路由。没有 iproute2 的平台返回空路由，
 * 由地址集合的变化承担判断。
 */
export async function readDefaultRoute(): Promise<DefaultRoute> {
  try {
    const { stdout } = await runFile("ip", ["-j", "route", "show", "default"], { timeout: 2000 });

    return parseDefaultRoutes(stdout);
  } catch (error) {
    if (isMissingCommand(error)) {
      return { interface: "", gateway: "" };
    }

    throw error;
  }
}

/** 当前网络状态的快照。 */
export async function readNetworkSnapshot(): Promise<NetworkSnapshot> {
  const interfaces = networkInterfaces();
  const route = await readDefaultRoute();

  return {
    interface: route.interface,
    gateway: route.gateway,
    addresses:
      route.interface === "" ? allAddresses(interfaces) : addressesOf(interfaces, route.interface),
  };
}

/** 接口名到运行状态的映射，读不到 `/sys/class/net` 时为空。 */
export async function readInterfaceStates(): Promise<Record<string, string>> {
  const root = "/sys/class/net";
  let names: string[];

  try {
    names = await readdir(root);
  } catch (error) {
    if (isMissingPath(error)) {
      return {};
    }

    throw error;
  }

  const states: Record<string, string> = {};

  for (const name of names) {
    try {
      states[name] = (await readFile(join(root, name, "operstate"), "utf8")).trim();
    } catch (error) {
      // 接口在目录读取与状态读取之间消失属于正常竞争。
      if (!isMissingPath(error)) {
        throw error;
      }
    }
  }

  return states;
}

/**
 * 轻量探测：每张网卡的 IPv4 地址与运行状态。
 * 不创建子进程，用于在两次完整快照之间发现切网。
 */
export function summarizeInterfaces(
  interfaces: NodeJS.Dict<NetworkInterfaceInfo[]>,
  states: Readonly<Record<string, string>>,
): string {
  const names = Object.keys(interfaces).sort();

  return names
    .map((name) => `${name}:${states[name] ?? "-"}:${addressesOf(interfaces, name).join(",")}`)
    .join("|");
}

/** 轻量探测的当前值，可直接比较。 */
export async function readInterfaceSummary(): Promise<string> {
  const states = await readInterfaceStates();

  return summarizeInterfaces(networkInterfaces(), states);
}

function isMissingPath(error: unknown): boolean {
  return errorCodeOf(error) === "ENOENT";
}

function errorCodeOf(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null || !("code" in error)) {
    return undefined;
  }

  const code = (error as { code?: unknown }).code;

  return typeof code === "string" ? code : undefined;
}

function isMissingCommand(error: unknown): boolean {
  return errorCodeOf(error) === "ENOENT";
}
