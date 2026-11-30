import { describe, expect, it, vi } from "vitest";
import type { PrismaClient } from "@prisma/client";
import type { ExpertTeamRosterDefinition } from "@humanthread/orchestration-core";
import {
  createExpertRosterDraft,
  grantExpertRosterToProject,
  listExpertRosters,
  publishExpertRosterVersion,
  readExpertRoster,
  readExpertRosterProjectGrant,
  revokeExpertRosterProjectGrant,
  saveExpertRosterDraft,
} from "./expert-roster-store";

const SPACE = "space:company:company_1";
const digest = (char: string) => char.repeat(32);
const roster = (): ExpertTeamRosterDefinition => ({
  name: "指标分析小组",
  roles: [
    { key: "owner", name: "负责人", kind: "human", memberIds: ["user_1"], capabilityVersionDigests: [] },
    { key: "analyst", name: "数据分析专家", kind: "expert", memberIds: [], capabilityVersionDigests: [digest("c")] },
  ],
  acceptance: { mode: "human", humanRoleKeys: ["owner"], evidenceKeys: ["analysis-report"] },
});

function fixture() {
  const rosters = new Map<string, any>();
  const versions = new Map<string, any>();
  const grants = new Map<string, any>();
  const tx: any = {
    project: { findUnique: vi.fn(async ({ where }: any) => where.id === "project_1" ? { spaceId: SPACE } : null) },
    expertTeamRosterRecord: {
      findUnique: vi.fn(async ({ where }: any) => rosters.get(where.id) ?? null),
      findFirst: vi.fn(async ({ where }: any) => [...rosters.values()].find((row) => row.id === where.id && row.spaceDigest === where.spaceDigest) ?? null),
      findMany: vi.fn(async ({ where }: any) => [...rosters.values()].filter((row) => row.spaceDigest === where.spaceDigest)),
      create: vi.fn(async ({ data }: any) => {
        const row = { ...data, createdAt: new Date(), updatedAt: new Date() };
        rosters.set(data.id, row);
        return row;
      }),
      updateMany: vi.fn(async ({ where, data }: any) => {
        const row = rosters.get(where.id);
        if (!row || (where.spaceDigest !== undefined && row.spaceDigest !== where.spaceDigest)
          || (where.draftRevision !== undefined && row.draftRevision !== where.draftRevision)
          || (where.publishedVersion !== undefined && row.publishedVersion !== where.publishedVersion)) return { count: 0 };
        Object.assign(row, data, { updatedAt: new Date() });
        return { count: 1 };
      }),
    },
    expertTeamRosterVersionRecord: {
      create: vi.fn(async ({ data }: any) => {
        versions.set(data.id, data);
        return data;
      }),
      findFirst: vi.fn(async ({ where }: any) => [...versions.values()].find((row) => row.rosterId === where.rosterId && row.version === where.version) ?? null),
      findUnique: vi.fn(async ({ where }: any) => versions.get(where.id) ?? null),
    },
    expertTeamProjectGrantRecord: {
      findUnique: vi.fn(async ({ where }: any) => grants.get(where.id) ?? null),
      create: vi.fn(async ({ data }: any) => {
        const row = { ...data, createdAt: new Date(), updatedAt: new Date(), revokedAt: null };
        grants.set(data.id, row);
        return row;
      }),
      updateMany: vi.fn(async ({ where, data }: any) => {
        const row = grants.get(where.id);
        if (!row || (where.status !== undefined && row.status !== where.status)) return { count: 0 };
        Object.assign(row, data, { updatedAt: new Date() });
        return { count: 1 };
      }),
    },
  };
  const db = { ...tx, $transaction: vi.fn(async (fn: any) => fn(tx)) } as unknown as PrismaClient;
  return { db, tx, rosters, versions, grants };
}

const createInput = {
  spaceId: SPACE, createdByUserId: "user_owner", key: "analytics", name: "指标分析小组", definition: roster(),
};

describe("专家团队名册仓库", () => {
  it("创建名册草稿并拒绝重复 key", async () => {
    const fx = fixture();
    const created = await createExpertRosterDraft(createInput, fx.db);
    expect(created.rosterId).toMatch(/^[0-9a-f]{32}$/);
    expect(fx.rosters.get(created.rosterId)).toMatchObject({ key: "analytics", status: "draft", draftRevision: 1, publishedVersion: 0 });
    await expect(createExpertRosterDraft(createInput, fx.db)).rejects.toMatchObject({ code: "roster_already_exists" });
  });

  it("保存草稿使用修订号 CAS", async () => {
    const fx = fixture();
    const created = await createExpertRosterDraft(createInput, fx.db);
    const saved = await saveExpertRosterDraft({
      spaceId: SPACE, rosterId: created.rosterId, expectedRevision: 1, name: "指标分析小组 v2", definition: roster(),
    }, fx.db);
    expect(saved).toMatchObject({ revision: 2 });
    await expect(saveExpertRosterDraft({
      spaceId: SPACE, rosterId: created.rosterId, expectedRevision: 1, name: "过期", definition: roster(),
    }, fx.db)).resolves.toBeNull();
  });

  it("发布不可变名册版本并递增发布版本", async () => {
    const fx = fixture();
    const created = await createExpertRosterDraft(createInput, fx.db);
    const invalid = roster();
    invalid.acceptance.humanRoleKeys = ["missing-owner"];
    await expect(publishExpertRosterVersion({
      spaceId: SPACE, rosterId: created.rosterId, expectedRevision: 1, expectedPublishedVersion: 0,
      definition: invalid, publishedAt: "2026-11-22T08:00:00.000Z",
    }, fx.db)).rejects.toMatchObject({ code: "roster_invalid_definition" });

    const published = await publishExpertRosterVersion({
      spaceId: SPACE, rosterId: created.rosterId, expectedRevision: 1, expectedPublishedVersion: 0,
      definition: roster(), publishedAt: "2026-11-22T08:00:00.000Z",
    }, fx.db);
    expect(published.version).toBe(1);
    expect(published.checksum).toMatch(/^[0-9a-f]{64}$/);
    expect(fx.rosters.get(created.rosterId)).toMatchObject({ status: "published", publishedVersion: 1 });
    const second = await publishExpertRosterVersion({
      spaceId: SPACE, rosterId: created.rosterId, expectedRevision: 1, expectedPublishedVersion: 1,
      definition: roster(), publishedAt: "2026-11-22T09:00:00.000Z",
    }, fx.db);
    expect(second.version).toBe(2);
  });

  it("读取与列表按空间隔离", async () => {
    const fx = fixture();
    const created = await createExpertRosterDraft(createInput, fx.db);
    expect((await readExpertRoster({ spaceId: SPACE, rosterId: created.rosterId }, fx.db))?.name).toBe("指标分析小组");
    expect(await readExpertRoster({ spaceId: "space:other", rosterId: created.rosterId }, fx.db)).toBeNull();
    expect((await listExpertRosters({ spaceId: SPACE }, fx.db)).map((item) => item.id)).toEqual([created.rosterId]);
    expect(await listExpertRosters({ spaceId: "space:other" }, fx.db)).toEqual([]);
  });
  it("名册精确版本授权项目，跨空间拒绝，重复授权幂等并可撤权", async () => {
    const fx = fixture();
    const created = await createExpertRosterDraft(createInput, fx.db);
    const published = await publishExpertRosterVersion({
      spaceId: SPACE, rosterId: created.rosterId, expectedRevision: 1, expectedPublishedVersion: 0,
      definition: roster(), publishedAt: "2026-11-22T08:00:00.000Z",
    }, fx.db);
    const grant = await grantExpertRosterToProject({
      projectId: "project_1", rosterId: created.rosterId, rosterVersionId: published.versionId, actorUserId: "user_owner",
    }, fx.db);
    expect(grant).toMatchObject({ created: true, status: "active" });
    const again = await grantExpertRosterToProject({
      projectId: "project_1", rosterId: created.rosterId, rosterVersionId: published.versionId, actorUserId: "user_owner",
    }, fx.db);
    expect(again).toMatchObject({ grantId: grant.grantId, created: false });
    expect((await readExpertRosterProjectGrant({ projectId: "project_1", rosterId: created.rosterId, rosterVersionId: published.versionId }, fx.db))?.status).toBe("active");
    expect(await revokeExpertRosterProjectGrant({ projectId: "project_1", rosterId: created.rosterId, rosterVersionId: published.versionId, actorUserId: "user_owner" }, fx.db)).toBe(true);
    expect((await readExpertRosterProjectGrant({ projectId: "project_1", rosterId: created.rosterId, rosterVersionId: published.versionId }, fx.db))?.status).toBe("revoked");

    const cross = fixture();
    const crossCreated = await createExpertRosterDraft(createInput, cross.db);
    const crossPublished = await publishExpertRosterVersion({
      spaceId: SPACE, rosterId: crossCreated.rosterId, expectedRevision: 1, expectedPublishedVersion: 0,
      definition: roster(), publishedAt: "2026-11-22T08:00:00.000Z",
    }, cross.db);
    cross.tx.project.findUnique.mockResolvedValueOnce({ spaceId: "space:other" });
    await expect(grantExpertRosterToProject({
      projectId: "project_1", rosterId: crossCreated.rosterId, rosterVersionId: crossPublished.versionId, actorUserId: "user_owner",
    }, cross.db)).rejects.toMatchObject({ code: "roster_project_space_mismatch" });
  });

});
