import { createHash } from "node:crypto";

import { describe, expect, it, vi } from "vitest";

import { createPluginInstaller, type PluginArchive } from "./installer";

const DIGEST_A = `sha256:${"a".repeat(64)}`;
const DIGEST_B = `sha256:${"b".repeat(64)}`;

const DEFAULT_ENTRIES = [
  { path: "humanthread-plugin.json", content: "{}" },
  { path: "dist/index.js", content: "export {}" },
];

function archive(
  entries: readonly { path: string; content: string }[] = DEFAULT_ENTRIES,
  digest = DIGEST_A,
): PluginArchive {
  return { digest, entries };
}

function installer(recordAudit = vi.fn()) {
  return createPluginInstaller({
    now: () => new Date("2026-11-04T00:00:00.000Z"),
    recordAudit,
  });
}

describe("插件安装状态机", () => {
  it("安装、升级、卸载与回滚并记录审计", () => {
    const recordAudit = vi.fn();
    const store = installer(recordAudit);

    const installed = store.install({ pluginId: "io.humanthread.video", version: "1.2.3", digest: DIGEST_A, archive: archive() });
    expect(installed).toMatchObject({ pluginId: "io.humanthread.video", version: "1.2.3", digest: DIGEST_A, status: "installed" });
    expect(store.get("io.humanthread.video")).toEqual(installed);

    const upgraded = store.install({ pluginId: "io.humanthread.video", version: "1.3.0", digest: DIGEST_B, archive: archive(undefined, DIGEST_B) });
    expect(upgraded).toMatchObject({
      version: "1.3.0",
      status: "installed",
      previous: { version: "1.2.3", digest: DIGEST_A },
    });

    const rolledBack = store.rollback("io.humanthread.video", { reason: "1.3.0 探测失败" });
    expect(rolledBack).toMatchObject({ version: "1.2.3", digest: DIGEST_A, status: "installed" });

    const uninstalled = store.uninstall("io.humanthread.video", { reason: "项目撤权" });
    expect(uninstalled).toMatchObject({ status: "uninstalled" });
    expect(store.get("io.humanthread.video")?.status).toBe("uninstalled");

    expect(recordAudit.mock.calls.map(([entry]) => entry.action)).toEqual([
      "installed",
      "installed",
      "rolled_back",
      "uninstalled",
    ]);
    expect(store.auditLog().map((entry) => entry.action)).toEqual(recordAudit.mock.calls.map(([entry]) => entry.action));
  });

  it("重复安装同一版本幂等，不产生新的 previous", () => {
    const store = installer();
    store.install({ pluginId: "io.humanthread.video", version: "1.2.3", digest: DIGEST_A, archive: archive() });
    const again = store.install({ pluginId: "io.humanthread.video", version: "1.2.3", digest: DIGEST_A, archive: archive() });
    expect(again.previous).toBeUndefined();
    expect(store.auditLog().filter((entry) => entry.action === "installed")).toHaveLength(1);
  });

  it("非法状态迁移返回稳定错误码", () => {
    const store = installer();
    expect(() => store.uninstall("io.humanthread.video", { reason: "x" }))
      .toThrow(expect.objectContaining({ code: "plugin_not_installed" }));
    expect(() => store.rollback("io.humanthread.video", { reason: "x" }))
      .toThrow(expect.objectContaining({ code: "plugin_rollback_unavailable" }));
    store.install({ pluginId: "io.humanthread.video", version: "1.2.3", digest: DIGEST_A, archive: archive() });
    expect(() => store.rollback("io.humanthread.video", { reason: "x" }))
      .toThrow(expect.objectContaining({ code: "plugin_rollback_unavailable" }));
  });

  it("插件包解包校验拒绝越界路径、重复条目和超限条目", () => {
    const store = installer();
    expect(() => store.install({
      pluginId: "io.humanthread.video",
      version: "1.2.3",
      digest: DIGEST_A,
      archive: archive([{ path: "../escape.js", content: "x" }]),
    })).toThrow(expect.objectContaining({ code: "plugin_archive_invalid" }));

    expect(() => store.install({
      pluginId: "io.humanthread.video",
      version: "1.2.3",
      digest: DIGEST_A,
      archive: archive([
        { path: "dist/index.js", content: "x" },
        { path: "dist/index.js", content: "y" },
      ]),
    })).toThrow(expect.objectContaining({ code: "plugin_archive_invalid" }));

    expect(() => store.install({
      pluginId: "io.humanthread.video",
      version: "1.2.3",
      digest: DIGEST_A,
      archive: { digest: DIGEST_A, entries: [{ path: "only.js", content: "x" }] },
    })).toThrow(expect.objectContaining({ code: "plugin_archive_invalid" }));
  });

  it("清单 digest 与安装 digest 不一致时拒绝安装", () => {
    const store = installer();
    expect(() => store.install({
      pluginId: "io.humanthread.video",
      version: "1.2.3",
      digest: DIGEST_A,
      archive: archive(undefined, DIGEST_B),
    })).toThrow(expect.objectContaining({ code: "plugin_digest_mismatch" }));
  });
});

describe("任务级插件沙箱", () => {
  it("不继承父进程环境与长期凭证，只注入任务级安全变量", () => {
    const store = installer();
    store.install({ pluginId: "io.humanthread.video", version: "1.2.3", digest: DIGEST_A, archive: archive() });
    const parentEnv = {
      PATH: "/usr/local/bin",
      DATABASE_URL: "postgres://secret",
      GITHUB_TOKEN: "token-value",
      AWS_SECRET_ACCESS_KEY: "secret",
    };

    const sandbox = store.startTaskSandbox({
      pluginId: "io.humanthread.video",
      taskId: "task-1",
      parentEnv,
      taskEnv: { TASK_ID: "task-1", PROJECT_SLUG: "humanthread" },
      requestedHosts: ["git.internal"],
      allowedHosts: ["git.internal"],
    });

    expect(sandbox).toMatchObject({
      pluginId: "io.humanthread.video",
      taskId: "task-1",
      env: { TASK_ID: "task-1", PROJECT_SLUG: "humanthread" },
      network: { mode: "allowlisted", hosts: ["git.internal"] },
    });
    expect(Object.keys(sandbox.env)).not.toContain("PATH");
    expect(JSON.stringify(sandbox)).not.toContain("postgres://secret");
    expect(JSON.stringify(sandbox)).not.toContain("token-value");
  });

  it("任务环境包含敏感变量名或越权网络时拒绝启动沙箱", () => {
    const store = installer();
    store.install({ pluginId: "io.humanthread.video", version: "1.2.3", digest: DIGEST_A, archive: archive() });
    expect(() => store.startTaskSandbox({
      pluginId: "io.humanthread.video",
      taskId: "task-1",
      taskEnv: { GIT_TOKEN: "secret" },
    })).toThrow(expect.objectContaining({ code: "plugin_sandbox_environment_forbidden" }));

    expect(() => store.startTaskSandbox({
      pluginId: "io.humanthread.video",
      taskId: "task-1",
      requestedHosts: ["evil.internal"],
      allowedHosts: ["git.internal"],
    })).toThrow(expect.objectContaining({ code: "plugin_network_forbidden" }));
  });

  it("未安装插件不能启动沙箱", () => {
    const store = installer();
    expect(() => store.startTaskSandbox({ pluginId: "io.missing", taskId: "task-1" }))
      .toThrow(expect.objectContaining({ code: "plugin_not_installed" }));
  });
});
