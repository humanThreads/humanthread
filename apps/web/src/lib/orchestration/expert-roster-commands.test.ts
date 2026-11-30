import { describe, expect, it, vi } from "vitest";
import {
  createExpertRosterCommand,
  grantExpertRosterCommand,
  publishExpertRosterCommand,
  revokeExpertRosterCommand,
  saveExpertRosterDraftCommand,
  type ExpertRosterCommandDependencies,
} from "./expert-roster-commands";

const digest = (char: string) => char.repeat(32);

function dependencies(): ExpertRosterCommandDependencies {
  return {
    authorizeSpace: vi.fn(async () => true),
    authorizeProject: vi.fn(async () => true),
    grantRoster: vi.fn(async () => ({ grantId: digest("e"), status: "active", created: true })),
    revokeRoster: vi.fn(async () => true),
    createDraft: vi.fn(async () => ({ rosterId: digest("a"), revision: 1 })),
    saveDraft: vi.fn(async () => ({ revision: 2 })),
    publishVersion: vi.fn(async () => ({ version: 1, checksum: "b".repeat(64), versionId: digest("c") })),
  };
}

describe("专家团队名册应用命令", () => {
  it("从行业模板创建名册，校验空间写权限并保留旧智能团队摘要", async () => {
    const denied = dependencies();
    denied.authorizeSpace = vi.fn(async () => false);
    await expect(createExpertRosterCommand({
      actorUserId: "user_owner", spaceId: "space_1", key: "analytics", name: "分析名册", templateId: "analytics",
    }, denied)).rejects.toMatchObject({ code: "roster_forbidden" });
    expect(denied.createDraft).not.toHaveBeenCalled();

    const ok = dependencies();
    await expect(createExpertRosterCommand({
      actorUserId: "user_owner", spaceId: "space_1", key: "analytics", name: "分析名册", templateId: "analytics",
      sourceSmartTeamDefinitionDigest: digest("d"),
    }, ok)).resolves.toMatchObject({ rosterId: digest("a"), revision: 1 });
    expect(ok.createDraft).toHaveBeenCalledWith(expect.objectContaining({
      spaceId: "space_1", key: "analytics", name: "分析名册", sourceSmartTeamDigest: digest("d"),
      definition: expect.objectContaining({ name: "分析名册", sourceSmartTeamDefinitionDigest: digest("d") }),
    }));
  });

  it("未知模板与无效输入明确拒绝", async () => {
    const deps = dependencies();
    await expect(createExpertRosterCommand({
      actorUserId: "user_owner", spaceId: "space_1", key: "analytics", templateId: "missing",
    }, deps)).rejects.toMatchObject({ code: "roster_template_not_found" });
    await expect(createExpertRosterCommand({
      actorUserId: "user_owner", spaceId: "space_1", key: "Bad Key", templateId: "analytics",
    }, deps)).rejects.toMatchObject({ code: "roster_invalid_request" });
  });

  it("保存草稿校验空间权限并透传修订号", async () => {
    const denied = dependencies();
    denied.authorizeSpace = vi.fn(async () => false);
    await expect(saveExpertRosterDraftCommand({
      actorUserId: "user_owner", spaceId: "space_1", rosterId: digest("a"), expectedRevision: 1,
      name: "分析名册 v2", definition: { name: "分析名册 v2", roles: [], acceptance: { mode: "human", humanRoleKeys: [], evidenceKeys: [] } },
    }, denied)).rejects.toMatchObject({ code: "roster_forbidden" });

    const ok = dependencies();
    await expect(saveExpertRosterDraftCommand({
      actorUserId: "user_owner", spaceId: "space_1", rosterId: digest("a"), expectedRevision: 1,
      name: "分析名册 v2", definition: { name: "分析名册 v2", roles: [], acceptance: { mode: "human", humanRoleKeys: [], evidenceKeys: [] } },
    }, ok)).resolves.toMatchObject({ revision: 2 });
    expect(ok.saveDraft).toHaveBeenCalledWith(expect.objectContaining({ expectedRevision: 1 }));
  });

  it("发布名册校验空间权限并生成不可变版本", async () => {
    const denied = dependencies();
    denied.authorizeSpace = vi.fn(async () => false);
    await expect(publishExpertRosterCommand({
      actorUserId: "user_owner", spaceId: "space_1", rosterId: digest("a"),
      expectedRevision: 1, expectedPublishedVersion: 0, definition: { name: "分析名册", roles: [], acceptance: { mode: "human", humanRoleKeys: [], evidenceKeys: [] } },
    }, denied)).rejects.toMatchObject({ code: "roster_forbidden" });

    const ok = dependencies();
    await expect(publishExpertRosterCommand({
      actorUserId: "user_owner", spaceId: "space_1", rosterId: digest("a"),
      expectedRevision: 1, expectedPublishedVersion: 0, definition: { name: "分析名册", roles: [], acceptance: { mode: "human", humanRoleKeys: [], evidenceKeys: [] } },
    }, ok)).resolves.toMatchObject({ version: 1, checksum: "b".repeat(64) });
    expect(ok.publishVersion).toHaveBeenCalledWith(expect.objectContaining({
      expectedRevision: 1, expectedPublishedVersion: 0, publishedByUserId: "user_owner",
    }));
  });
  it("名册项目授权与撤权校验项目写权限", async () => {
    const denied = dependencies();
    denied.authorizeProject = vi.fn(async () => false);
    await expect(grantExpertRosterCommand({
      actorUserId: "user_owner", projectId: "project_1", rosterId: digest("a"), rosterVersionId: digest("c"),
    }, denied)).rejects.toMatchObject({ code: "roster_forbidden" });
    await expect(revokeExpertRosterCommand({
      actorUserId: "user_owner", projectId: "project_1", rosterId: digest("a"), rosterVersionId: digest("c"),
    }, denied)).rejects.toMatchObject({ code: "roster_forbidden" });

    const ok = dependencies();
    await expect(grantExpertRosterCommand({
      actorUserId: "user_owner", projectId: "project_1", rosterId: digest("a"), rosterVersionId: digest("c"),
    }, ok)).resolves.toMatchObject({ grantId: digest("e"), created: true });
    await expect(revokeExpertRosterCommand({
      actorUserId: "user_owner", projectId: "project_1", rosterId: digest("a"), rosterVersionId: digest("c"),
    }, ok)).resolves.toBe(true);
  });

});
