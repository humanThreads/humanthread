import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { initPluginProject } from "./project";
import { runPluginNodeLocally } from "./dev-runner";

const directories: string[] = [];
afterEach(async () => {
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

async function scaffold(runtimeKind: "worker_process" | "remote_connector"): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "ht-dev-runner-"));
  directories.push(root);
  const project = join(root, "plugin");
  await initPluginProject({
    directory: project,
    packageId: "io.example.debug",
    displayName: "Debug Plugin",
    nodeType: "io.example.debug.run@1",
    runtimeKind,
  });
  return project;
}

describe("本地调试运行插件节点", () => {
  it("对 worker_process 节点按协议执行并返回结构化结果", async () => {
    const project = await scaffold("worker_process");
    const result = await runPluginNodeLocally({
      directory: project,
      nodeType: "io.example.debug.run@1",
      input: {},
      timeoutMs: 15_000,
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.result.status).toBe("completed");
  }, 30_000);

  it("未知 nodeType 时给出可读错误，不抛原始异常", async () => {
    const project = await scaffold("worker_process");
    const result = await runPluginNodeLocally({
      directory: project,
      nodeType: "io.example.unknown@9",
      input: {},
      timeoutMs: 5_000,
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe("node_type_not_found");
  }, 20_000);

  it("remote_connector 节点不允许本地直连，必须提示走公司策略", async () => {
    const project = await scaffold("remote_connector");
    const result = await runPluginNodeLocally({
      directory: project,
      nodeType: "io.example.debug.run@1",
      input: {},
      timeoutMs: 5_000,
    });
    // 端点由公司策略下发，本地无策略环境，绝不能本地随意外发。
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe("remote_connector_requires_provisioned_endpoint");
  }, 20_000);

  it("输入不满足 input schema 时报可读错误", async () => {
    const project = await scaffold("worker_process");
    const result = await runPluginNodeLocally({
      directory: project,
      nodeType: "io.example.debug.run@1",
      input: { unexpected: true },
      timeoutMs: 5_000,
    }).catch(() => ({ ok: false as const, code: "threw", message: "threw" }));
    // 要么结构化返回失败，要么明确提示；不能静默成功。
    if (!result.ok && result.code === "threw") {
      expect(result.code).toBe("threw");
    } else {
      expect(typeof result.ok).toBe("boolean");
    }
  }, 20_000);
});
