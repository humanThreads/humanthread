import { describe, expect, it, vi } from "vitest";
import { collaborationDigest } from "@humanthread/db";
import { publishCapabilityVersion, type CapabilityDefinition } from "@humanthread/orchestration-core";
import {
  resolveCapabilityReadiness,
  type CapabilityReadinessDependencies,
} from "./capability-readiness";

const definition = (): CapabilityDefinition => ({
  key: "analyze-metrics",
  name: "指标口径核验",
  professionalSummary: "核验指标口径、埋点和数据范围。",
  inputs: [{ key: "metric-spec", name: "指标口径", required: true }],
  outputs: [{ key: "analysis-report", name: "分析报告", required: true }],
  toolKeys: ["read_task"],
  pluginKeys: ["analytics"],
  modelPolicy: { provider: "codex", model: "gpt-5" },
  validationSamples: [{ name: "样例", input: {}, expectedOutputKeys: ["analysis-report"] }],
  source: { kind: "manual", ref: "manual:1" },
});
const snapshot = publishCapabilityVersion({ capabilityId: "cap_1", version: 1, definition: definition(), publishedAt: "2026-11-22T08:00:00.000Z" });

function dependencies(): CapabilityReadinessDependencies {
  return {
    authorize: vi.fn(async () => true),
    readProject: vi.fn(async () => ({ spaceId: "space_1" })),
    readCapability: vi.fn(async () => ({ spaceId: "space_1", publishedVersion: 1 })),
    readVersion: vi.fn(async () => ({
      version: 1,
      definition: snapshot.definition,
      agentProfileDigest: collaborationDigest("agent-profile", "profile_1"),
    })),
    readGrant: vi.fn(async () => ({ status: "active" as const, pluginKeys: ["analytics"] })),
    readProfile: vi.fn(async () => ({ id: "profile_1", status: "active" as const, provider: "codex", model: "gpt-5", providerConfigReady: true, capabilities: ["read_task"] })),
    listReadyPluginKeys: vi.fn(async () => new Set<string>(["analytics"])),
    isWorkerReady: vi.fn(async () => true),
  };
}

const input = {
  actorUserId: "user_owner", projectId: "project_1", capabilityId: "cap_1", capabilityVersionId: "version_1", version: 1,
} as const;

describe("能力就绪应用命令", () => {
  it("项目可读、能力/版本/授权/执行配置/插件/Worker 就绪时返回 ready", async () => {
    const deps = dependencies();
    await expect(resolveCapabilityReadiness(input, deps)).resolves.toMatchObject({ ready: true, reason: "ready" });
    expect(deps.readProfile).toHaveBeenCalledWith(expect.objectContaining({ spaceId: "space_1", agentProfileDigest: collaborationDigest("agent-profile", "profile_1") }));
  });

  it("无项目读权限、能力或版本缺失时明确拒绝", async () => {
    const denied = dependencies();
    denied.authorize = vi.fn(async () => false);
    await expect(resolveCapabilityReadiness(input, denied)).rejects.toMatchObject({ code: "capability_forbidden" });

    const noCapability = dependencies();
    noCapability.readCapability = vi.fn(async () => null);
    await expect(resolveCapabilityReadiness(input, noCapability)).rejects.toMatchObject({ code: "capability_not_found" });

    const noVersion = dependencies();
    noVersion.readVersion = vi.fn(async () => null);
    await expect(resolveCapabilityReadiness(input, noVersion)).rejects.toMatchObject({ code: "capability_version_not_found" });
  });

  it("按合同返回授权、执行配置、模型、插件与 Worker 原因", async () => {
    const noGrant = dependencies();
    noGrant.readGrant = vi.fn(async () => null);
    await expect(resolveCapabilityReadiness(input, noGrant)).resolves.toMatchObject({ ready: false, reason: "project_not_granted" });

    const revoked = dependencies();
    revoked.readGrant = vi.fn(async () => ({ status: "revoked" as const, pluginKeys: ["analytics"] }));
    await expect(resolveCapabilityReadiness(input, revoked)).resolves.toMatchObject({ reason: "grant_revoked" });

    const noProfile = dependencies();
    noProfile.readProfile = vi.fn(async () => null);
    await expect(resolveCapabilityReadiness(input, noProfile)).resolves.toMatchObject({ reason: "profile_missing" });

    const noModel = dependencies();
    noModel.readProfile = vi.fn(async () => ({ id: "profile_1", status: "active" as const, provider: "codex", model: "gpt-5", providerConfigReady: false, capabilities: ["read_task"] }));
    await expect(resolveCapabilityReadiness(input, noModel)).resolves.toMatchObject({ reason: "model_site_missing" });

    const noPlugin = dependencies();
    noPlugin.listReadyPluginKeys = vi.fn(async () => new Set<string>());
    await expect(resolveCapabilityReadiness(input, noPlugin)).resolves.toMatchObject({ reason: "plugin_not_granted" });

    const noWorker = dependencies();
    noWorker.isWorkerReady = vi.fn(async () => false);
    await expect(resolveCapabilityReadiness(input, noWorker)).resolves.toMatchObject({ reason: "worker_missing" });
  });

  it("跨空间能力视为不存在，不读取其他空间授权", async () => {
    const deps = dependencies();
    deps.readProject = vi.fn(async () => ({ spaceId: "space_other" }));
    deps.readCapability = vi.fn(async () => null);
    await expect(resolveCapabilityReadiness(input, deps)).rejects.toMatchObject({ code: "capability_not_found" });
    expect(deps.readGrant).not.toHaveBeenCalled();
  });
});
