import { describe, expect, it, vi } from "vitest";
import type { CapabilityDefinition } from "@humanthread/orchestration-core";
import {
  createExpertCapabilityCommand,
  grantExpertCapabilityCommand,
  publishExpertCapabilityCommand,
  revokeExpertCapabilityCommand,
  saveExpertCapabilityDraftCommand,
  type CapabilityCommandDependencies,
} from "./capability-commands";

const definition = (): CapabilityDefinition => ({
  key: "analyze-metrics",
  name: "指标口径核验",
  professionalSummary: "核验指标口径、埋点和数据范围。",
  inputs: [{ key: "metric-spec", name: "指标口径", required: true }],
  outputs: [{ key: "analysis-report", name: "分析报告", required: true }],
  toolKeys: ["read_task"],
  pluginKeys: ["analytics"],
  modelPolicy: { provider: "codex" },
  validationSamples: [{ name: "样例", input: {}, expectedOutputKeys: ["analysis-report"] }],
  source: { kind: "manual", ref: "manual:1" },
});

function dependencies(): CapabilityCommandDependencies {
  return {
    authorizeSpace: vi.fn(async () => true),
    authorizeProject: vi.fn(async () => true),
    createDraft: vi.fn(async () => ({ capabilityId: "a".repeat(32), revision: 1 })),
    saveDraft: vi.fn(async () => ({ revision: 2 })),
    publishVersion: vi.fn(async () => ({ version: 1, checksum: "b".repeat(64), versionId: "c".repeat(32) })),
    grantCapability: vi.fn(async () => ({ grantId: "d".repeat(32), status: "active", created: true })),
    revokeGrant: vi.fn(async () => true),
  };
}

const createInput = {
  actorUserId: "user_owner", spaceId: "space_1", key: "analyze-metrics", name: "指标口径核验",
  professionalSummary: "核验指标口径、埋点和数据范围。", sourceKind: "manual" as const, sourceRef: "manual:1",
  definition: definition(),
};

describe("专家能力应用命令", () => {
  it("创建能力校验空间写权限与输入", async () => {
    const denied = dependencies();
    denied.authorizeSpace = vi.fn(async () => false);
    await expect(createExpertCapabilityCommand(createInput, denied)).rejects.toMatchObject({ code: "capability_forbidden" });
    expect(denied.createDraft).not.toHaveBeenCalled();

    const invalid = dependencies();
    await expect(createExpertCapabilityCommand({ ...createInput, key: "A Bad Key" }, invalid)).rejects.toMatchObject({ code: "capability_invalid_request" });

    const ok = dependencies();
    await expect(createExpertCapabilityCommand(createInput, ok)).resolves.toMatchObject({ capabilityId: "a".repeat(32), revision: 1 });
    expect(ok.createDraft).toHaveBeenCalledWith(expect.objectContaining({ spaceId: "space_1", createdByUserId: "user_owner", key: "analyze-metrics" }));
  });

  it("保存草稿校验空间权限并透传修订号", async () => {
    const denied = dependencies();
    denied.authorizeSpace = vi.fn(async () => false);
    await expect(saveExpertCapabilityDraftCommand({
      actorUserId: "user_owner", spaceId: "space_1", capabilityId: "a".repeat(32), expectedRevision: 1,
      name: "指标口径核验 v2", professionalSummary: "新说明", definition: definition(),
    }, denied)).rejects.toMatchObject({ code: "capability_forbidden" });

    const ok = dependencies();
    await expect(saveExpertCapabilityDraftCommand({
      actorUserId: "user_owner", spaceId: "space_1", capabilityId: "a".repeat(32), expectedRevision: 1,
      name: "指标口径核验 v2", professionalSummary: "新说明", definition: definition(),
    }, ok)).resolves.toMatchObject({ revision: 2 });
    expect(ok.saveDraft).toHaveBeenCalledWith(expect.objectContaining({ expectedRevision: 1, capabilityId: "a".repeat(32) }));
  });

  it("发布能力校验空间权限并生成精确版本", async () => {
    const denied = dependencies();
    denied.authorizeSpace = vi.fn(async () => false);
    await expect(publishExpertCapabilityCommand({
      actorUserId: "user_owner", spaceId: "space_1", capabilityId: "a".repeat(32),
      expectedRevision: 1, expectedPublishedVersion: 0, definition: definition(),
    }, denied)).rejects.toMatchObject({ code: "capability_forbidden" });

    const ok = dependencies();
    await expect(publishExpertCapabilityCommand({
      actorUserId: "user_owner", spaceId: "space_1", capabilityId: "a".repeat(32),
      expectedRevision: 1, expectedPublishedVersion: 0, definition: definition(),
    }, ok)).resolves.toMatchObject({ version: 1, versionId: "c".repeat(32) });
    expect(ok.publishVersion).toHaveBeenCalledWith(expect.objectContaining({
      expectedRevision: 1, expectedPublishedVersion: 0, publishedByUserId: "user_owner",
    }));
  });

  it("项目授权与撤权校验项目写权限", async () => {
    const denied = dependencies();
    denied.authorizeProject = vi.fn(async () => false);
    await expect(grantExpertCapabilityCommand({
      actorUserId: "user_owner", projectId: "project_1", capabilityId: "a".repeat(32), capabilityVersionId: "c".repeat(32), pluginKeys: ["analytics"],
    }, denied)).rejects.toMatchObject({ code: "capability_forbidden" });
    await expect(revokeExpertCapabilityCommand({
      actorUserId: "user_owner", projectId: "project_1", capabilityId: "a".repeat(32), capabilityVersionId: "c".repeat(32),
    }, denied)).rejects.toMatchObject({ code: "capability_forbidden" });

    const ok = dependencies();
    await expect(grantExpertCapabilityCommand({
      actorUserId: "user_owner", projectId: "project_1", capabilityId: "a".repeat(32), capabilityVersionId: "c".repeat(32), pluginKeys: ["analytics"],
    }, ok)).resolves.toMatchObject({ grantId: "d".repeat(32), created: true });
    await expect(revokeExpertCapabilityCommand({
      actorUserId: "user_owner", projectId: "project_1", capabilityId: "a".repeat(32), capabilityVersionId: "c".repeat(32),
    }, ok)).resolves.toBe(true);
  });
});
