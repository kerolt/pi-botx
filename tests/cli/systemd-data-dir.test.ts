import { describe, expect, it } from "vitest";
import type { CliIo } from "../../src/cli/io.ts";
import { serviceInstall, serviceUninstall } from "../../src/cli/systemd/service.ts";
import { resolvePiImPaths } from "../../src/core/config/paths.ts";

const io: CliIo = {
  stdout: () => undefined,
  stderr: () => undefined,
};

const customPaths = resolvePiImPaths({
  PI_CODING_AGENT_DIR: "/srv/pi-agent",
  PI_IM_DATA_DIR: "/srv/pi-data",
});

describe("systemd 与自定义数据目录", () => {
  it("安装时拒绝自定义数据目录", async () => {
    await expect(serviceInstall({ paths: customPaths, json: false, io })).rejects.toThrow(
      "systemd 安装和卸载只支持默认数据目录",
    );
  });

  it("卸载时拒绝自定义数据目录", async () => {
    await expect(
      serviceUninstall({ paths: customPaths, json: false, io, interactive: false }),
    ).rejects.toThrow("systemd 安装和卸载只支持默认数据目录");
  });
});
