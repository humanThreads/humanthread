import { describe, expect, it, vi } from "vitest";
import type { ExpertTeamRosterDefinition } from "@humanthread/orchestration-core";
import {
  resolveExpertRosterReadiness,
  type ExpertRosterReadinessDependencies,
} from "./expert-roster-readiness";

const digest = (char: string) => char.repeat(32);
const roster = (): ExpertTeamRosterDefinition => ({
  name: "指标分析小组",
  roles: [
    { key: "owner", name: "负责人", kind: "human", memberIds: ["user_1"], capabilityVersionDigests: [] },
    { key: "analyst", name: "数据分析专家", kind: "expert", memberIds: [], capabilityVersionDigests: [digest("c")] },
  ],
  acceptance: { mode: "human", humanRoleKeys: ["owner"], evidenceKeys: ["analysis-report"] },
});

function dependencies(): ExpertRosterReadinessDependencies {
  return {
    authorizeProject: vi.fn(async () => true),
    readProject: vi.fn(async () => ({ spaceId: "space_1" })),
    readRosterVersion: vi.fn(async () => ({ version: 1, definition: roster() })),
    readProjectGrant: vi.fn(async () => ({ status: "active" as const })),
    listReadyHumanIds: vi.fn(async () => new Set<string>(["user_1"])),
    resolveCapability: vi.fn(async () => ({ ready: true })),
  };
}

const input = {
  actorUserId: "user_owner", projectId: "project_1", rosterId: digest("a"), rosterVersionId: digest("b"),
} as const;

describe("名册就绪应用命令", () => {
  it("项目授权、人类成员、能力版本与证据都就绪时返回 ready", async () => {
    const deps = dependencies();
    await expect(resolveExpertRosterReadiness(input, deps)).resolves.toMatchObject({ ready: true, reasons: [] });
    expect(deps.readRosterVersion).toHaveBeenCalledWith(expect.objectContaining({ spaceId: "space_1", rosterId: digest("a"), rosterVersionId: digest("b") }));
    expect(deps.resolveCapability).toHaveBeenCalledWith({ actorUserId: "user_owner", projectId: "project_1", capabilityVersionId: digest("c") });
  });

  it("无项目读权限、项目或名册版本缺失时明确拒绝", async () => {
    const denied = dependencies();
    denied.authorizeProject = vi.fn(async () => false);
    await expect(resolveExpertRosterReadiness(input, denied)).rejects.toMatchObject({ code: "roster_forbidden" });

    const noProject = dependencies();
    noProject.readProject = vi.fn(async () => null);
    await expect(resolveExpertRosterReadiness(input, noProject)).rejects.toMatchObject({ code: "roster_project_not_found" });

    const noVersion = dependencies();
    noVersion.readRosterVersion = vi.fn(async () => null);
    await expect(resolveExpertRosterReadiness(input, noVersion)).rejects.toMatchObject({ code: "roster_version_not_found" });
  });

  it("缺授权、撤权、成员/能力未就绪时按原因返回", async () => {
    const noGrant = dependencies();
    noGrant.readProjectGrant = vi.fn(async () => null);
    await expect(resolveExpertRosterReadiness(input, noGrant)).resolves.toMatchObject({
      ready: false, reasons: expect.arrayContaining([expect.objectContaining({ code: "project_grant_missing" })]),
    });

    const revoked = dependencies();
    revoked.readProjectGrant = vi.fn(async () => ({ status: "revoked" as const }));
    await expect(resolveExpertRosterReadiness(input, revoked)).resolves.toMatchObject({
      ready: false, reasons: expect.arrayContaining([expect.objectContaining({ code: "project_grant_revoked" })]),
    });

    const notReady = dependencies();
    notReady.listReadyHumanIds = vi.fn(async () => new Set<string>());
    notReady.resolveCapability = vi.fn(async () => ({ ready: false, reason: "model_site_missing" }));
    const result = await resolveExpertRosterReadiness(input, notReady);
    expect(result.ready).toBe(false);
    expect(result.reasons).toEqual(expect.arrayContaining([
      expect.objectContaining({ code: "missing_human", roleKey: "owner" }),
      expect.objectContaining({ code: "capability_not_ready", roleKey: "analyst" }),
      expect.objectContaining({ code: "acceptance_role_missing", roleKey: "owner" }),
    ]));
  });
});
