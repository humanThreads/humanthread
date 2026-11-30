import { describe, expect, it } from "vitest";

import {
  createInMemoryTaskVersionStore,
  freezeTaskVersions,
  readTaskVersions,
  type VersionCatalogPort,
  type VersionResolutionRequest,
} from "./freeze";
import { parseVersionRef, type VersionKind, type VersionRef } from "./types";

const DIGEST_A = `sha256:${"1".repeat(64)}`;
const DIGEST_B = `sha256:${"2".repeat(64)}`;

function ref(kind: VersionKind, version: string, digest: string): VersionRef {
  return parseVersionRef({
    kind,
    version,
    digest,
    signature: "c2lnbmF0dXJlLWZpeHR1cmU=",
    compatibility: ">=0.1.0 <0.3.0",
  });
}

function catalog(entries: Record<string, VersionRef>): VersionCatalogPort {
  return {
    resolve(request: VersionResolutionRequest): VersionRef | null {
      return entries[`${request.kind}:${request.selector}`] ?? null;
    },
  };
}

function dependencies(entries?: Record<string, VersionRef>) {
  return {
    catalog: catalog(entries ?? {
      "agent:codex@1": ref("agent", "codex@1.0.0", DIGEST_A),
      "plugin:qa@2": ref("plugin", "qa@2.0.0", DIGEST_B),
    }),
    store: createInMemoryTaskVersionStore(),
    humanThreadVersion: "0.2.0",
    now: () => new Date("2026-11-04T00:00:00.000Z"),
  };
}

describe("任务版本冻结", () => {
  it("冻结请求的版本并可按任务读取", async () => {
    const deps = dependencies();
    const frozen = await freezeTaskVersions({
      taskId: "task-1",
      requested: { agent: "codex@1", plugin: "qa@2" },
    }, deps);

    expect(frozen.taskId).toBe("task-1");
    expect(frozen.frozenAt).toBe("2026-11-04T00:00:00.000Z");
    expect(frozen.agent).toEqual(ref("agent", "codex@1.0.0", DIGEST_A));
    expect(frozen.plugin).toEqual(ref("plugin", "qa@2.0.0", DIGEST_B));
    expect(frozen.digest).toMatch(/^sha256:[a-f0-9]{64}$/u);

    const read = await readTaskVersions("task-1", deps);
    expect(read).toEqual(frozen);
    expect(read.agent).toBe(frozen.agent);
  });

  it("重复冻结同一请求幂等且不会替换引用", async () => {
    const deps = dependencies();
    const first = await freezeTaskVersions({ taskId: "task-2", requested: { agent: "codex@1" } }, deps);
    const second = await freezeTaskVersions({ taskId: "task-2", requested: { agent: "codex@1" } }, deps);
    expect(second).toEqual(first);
    expect((await readTaskVersions("task-2", deps)).agent).toEqual(first.agent);
  });

  it("任务已冻结后请求其他版本时拒绝替换", async () => {
    const entries = {
      "agent:codex@1": ref("agent", "codex@1.0.0", DIGEST_A),
      "agent:codex@2": ref("agent", "codex@2.0.0", DIGEST_B),
    };
    const deps = dependencies(entries);
    await freezeTaskVersions({ taskId: "task-3", requested: { agent: "codex@1" } }, deps);
    await expect(freezeTaskVersions({ taskId: "task-3", requested: { agent: "codex@2" } }, deps))
      .rejects.toMatchObject({ code: "version_frozen_conflict" });
    await expect(readTaskVersions("task-3", deps)).resolves.toMatchObject({
      agent: ref("agent", "codex@1.0.0", DIGEST_A),
    });
  });

  it("缺版本时返回 version_not_available", async () => {
    const deps = dependencies();
    await expect(freezeTaskVersions({ taskId: "task-4", requested: { workflow: "missing@1" } }, deps))
      .rejects.toMatchObject({ code: "version_not_available" });
  });

  it("版本与网关契约不兼容时拒绝冻结", async () => {
    const entries = {
      "agent:codex@1": parseVersionRef({
        kind: "agent",
        version: "codex@1.0.0",
        digest: DIGEST_A,
        signature: "c2lnbmF0dXJlLWZpeHR1cmU=",
        compatibility: ">=9.0.0",
      }),
    };
    const deps = dependencies(entries);
    await expect(freezeTaskVersions({ taskId: "task-5", requested: { agent: "codex@1" } }, deps))
      .rejects.toMatchObject({ code: "version_contract_incompatible" });
  });

  it("空请求或非法 kind 被拒绝", async () => {
    const deps = dependencies();
    await expect(freezeTaskVersions({ taskId: "task-6", requested: {} }, deps))
      .rejects.toMatchObject({ code: "version_request_empty" });
    await expect(freezeTaskVersions({
      taskId: "task-7",
      requested: { model: "gpt@1" } as unknown as Record<VersionKind, string>,
    }, deps)).rejects.toMatchObject({ code: "version_kind_invalid" });
  });

  it("未冻结的任务读取时返回 version_frozen_missing", async () => {
    const deps = dependencies();
    await expect(readTaskVersions("task-missing", deps))
      .rejects.toMatchObject({ code: "version_frozen_missing" });
  });

  it("冻结后卸载/滚动新版本不会改变任务内版本", async () => {
    const deps = dependencies({
      "agent:codex@1": ref("agent", "codex@1.0.0", DIGEST_A),
      "agent:codex@2": ref("agent", "codex@2.0.0", DIGEST_B),
    });
    const frozen = await freezeTaskVersions({ taskId: "task-running", requested: { agent: "codex@1" } }, deps);
    // 模拟其它任务升级/滚动：注册新版本可用，但任务读取仍返回冻结引用。
    await freezeTaskVersions({ taskId: "task-other", requested: { agent: "codex@2" } }, deps);
    const running = await readTaskVersions("task-running", deps);
    expect(running.agent).toBe(frozen.agent);
    expect(running.agent?.digest).toBe(DIGEST_A);
  });
});
