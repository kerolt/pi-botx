import type { NetworkInterfaceInfo } from "node:os";
import { describe, expect, it } from "vitest";
import {
  addressesOf,
  allAddresses,
  parseDefaultRoutes,
  snapshotKey,
  summarizeInterfaces,
} from "../../src/core/network/snapshot.js";

function address(
  value: string,
  family: "IPv4" | "IPv6" = "IPv4",
  internal = false,
): NetworkInterfaceInfo {
  const base = { address: value, netmask: "255.255.255.0", mac: "00:00:00:00:00:00", internal };

  if (family === "IPv6") {
    return { ...base, family, cidr: `${value}/64`, scopeid: 0 };
  }

  return { ...base, family, cidr: `${value}/24` };
}

describe("parseDefaultRoutes", () => {
  it("取第一条带出口网卡的路由", () => {
    const output = JSON.stringify([
      { dst: "default", gateway: "10.65.0.1", dev: "enp172s0" },
      { dst: "default", gateway: "10.65.0.2", dev: "wlp173s0", metric: 600 },
    ]);

    expect(parseDefaultRoutes(output)).toEqual({
      interface: "enp172s0",
      gateway: "10.65.0.1",
    });
  });

  it("跳过没有网卡的条目", () => {
    const output = JSON.stringify([{ dst: "default" }, { dst: "default", dev: "tun0" }]);

    expect(parseDefaultRoutes(output).interface).toBe("tun0");
  });

  it("没有默认路由时两项为空", () => {
    expect(parseDefaultRoutes("[]")).toEqual({ interface: "", gateway: "" });
  });

  it("输出不是数组时抛错", () => {
    expect(() => parseDefaultRoutes("{}")).toThrowError("默认路由输出不是数组");
  });
});

describe("addressesOf", () => {
  it("只取非内部 IPv4 地址并排序", () => {
    const interfaces = {
      enp172s0: [
        address("10.65.222.104"),
        address("10.65.222.10"),
        address("::1", "IPv6"),
        address("127.0.0.1", "IPv4", true),
      ],
    };

    expect(addressesOf(interfaces, "enp172s0")).toEqual(["10.65.222.10", "10.65.222.104"]);
  });

  it("网卡不存在时返回空数组", () => {
    expect(addressesOf({}, "missing")).toEqual([]);
  });
});

describe("allAddresses", () => {
  it("汇总全部网卡的非内部 IPv4 地址", () => {
    const interfaces = {
      lo: [address("127.0.0.1", "IPv4", true)],
      enp172s0: [address("10.65.222.104")],
      tun0: [address("10.112.112.2")],
    };

    expect(allAddresses(interfaces)).toEqual(["10.112.112.2", "10.65.222.104"]);
  });
});

describe("summarizeInterfaces", () => {
  it("按接口名排序，包含运行状态与地址", () => {
    const interfaces = {
      wlp173s0: [address("10.206.211.202")],
      enp172s0: [address("10.65.222.104"), address("10.65.222.10")],
    };

    expect(summarizeInterfaces(interfaces, { enp172s0: "up", wlp173s0: "dormant" })).toBe(
      "enp172s0:up:10.65.222.10,10.65.222.104|wlp173s0:dormant:10.206.211.202",
    );
  });

  it("读不到状态的接口标记为短横线", () => {
    expect(summarizeInterfaces({ tun0: [address("10.112.112.2")] }, {})).toBe(
      "tun0:-:10.112.112.2",
    );
  });

  it("地址集合与状态都变化时摘要不同", () => {
    const interfaces = { wlp173s0: [address("10.206.211.202")] };
    const up = summarizeInterfaces(interfaces, { wlp173s0: "up" });
    const down = summarizeInterfaces(interfaces, { wlp173s0: "down" });
    const moved = summarizeInterfaces(
      { wlp173s0: [address("10.206.211.203")] },
      { wlp173s0: "up" },
    );

    expect(up).not.toBe(down);
    expect(up).not.toBe(moved);
  });
});

describe("snapshotKey", () => {
  it("默认路由或地址变化都会产生不同的键", () => {
    const base = { interface: "enp172s0", gateway: "10.65.0.1", addresses: ["10.65.222.104"] };

    expect(snapshotKey(base)).toBe(snapshotKey({ ...base }));
    expect(snapshotKey(base)).not.toBe(snapshotKey({ ...base, interface: "wlp173s0" }));
    expect(snapshotKey(base)).not.toBe(snapshotKey({ ...base, addresses: [] }));
  });
});
