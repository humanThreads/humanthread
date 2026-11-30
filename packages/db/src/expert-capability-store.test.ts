import { describe, expect, it, vi } from "vitest";
import type { PrismaClient } from "@prisma/client";
import type { CapabilityDefinition } from "@humanthread/orchestration-core";
import {
  createExpertCapabilityDraft,
  grantExpertCapabilityToProject,
  listExpertCapabilities,
  publishExpertCapabilityVersion,
  readExpertCapability,
  readExpertCapabilityGrant,
  revokeExpertCapabilityGrant,
  saveExpertCapabilityDraft,
} from "./expert-capability-store";

const SPACE = "space:company:company_1";
const PROJECT = "project_1";
const definition = (): CapabilityDefinition => ({
  key: "analyze-metrics",
  name: "指标口径核验",
  professionalSummary: "核验指标口径、埋点和数据范围，指出结论适用边界。",
  inputs: [{ key: "metric-spec", name: "指标口径", required: true }],
  outputs: [{ key: "analysis-report", name: "分析报告", required: true }],
  toolKeys: ["read_task"],
  pluginKeys: ["analytics"],
  modelPolicy: { provider: "codex", model: "gpt-5" },
  validationSamples: [{ name: "样例", input: { metric: "retention" }, expectedOutputKeys: ["analysis-report"] }],
  source: { kind: "manual", ref: "manual:1" },
});

const createInput = {
  spaceId: SPACE,
  createdByUserId: "user_owner",
  key: "analyze-metrics",
  name: "指标口径核验",
  professionalSummary: "核验指标口径、埋点和数据范围，指出结论适用边界。",
  agentProfileId: "profile_1",
  sourceKind: "manual" as const,
  sourceRef: "manual:1",
  definition: definition(),
};

function fixture(projectSpace = SPACE) {
  const capabilities = new Map<string, any>();
  const versions = new Map<string, any>();
  const grants = new Map<string, any>();
  const tx: any = {
    project: { findUnique: vi.fn(async ({ where }: any) => where.id === PROJECT ? { spaceId: projectSpace } : null) },
    expertCapabilityRecord: {
      findUnique: vi.fn(async ({ where }: any) => capabilities.get(where.id) ?? null),
      findFirst: vi.fn(async ({ where }: any) => [...capabilities.values()].find((row) => row.id === where.id && row.spaceDigest === where.spaceDigest) ?? null),
      findMany: vi.fn(async ({ where }: any) => [...capabilities.values()].filter((row) => row.spaceDigest === where.spaceDigest)),
      create: vi.fn(async ({ data }: any) => {
        const row = { ...data, createdAt: new Date(), updatedAt: new Date() };
        capabilities.set(data.id, row);
        return row;
      }),
      updateMany: vi.fn(async ({ where, data }: any) => {
        const row = capabilities.get(where.id);
        if (!row || (where.spaceDigest !== undefined && row.spaceDigest !== where.spaceDigest)
          || (where.draftRevision !== undefined && row.draftRevision !== where.draftRevision)
          || (where.publishedVersion !== undefined && row.publishedVersion !== where.publishedVersion)) return { count: 0 };
        Object.assign(row, data, { updatedAt: new Date() });
        return { count: 1 };
      }),
    },
    expertCapabilityVersionRecord: {
      create: vi.fn(async ({ data }: any) => {
        const row = { ...data };
        versions.set(data.id, row);
        return row;
      }),
      findUnique: vi.fn(async ({ where }: any) => versions.get(where.id) ?? null),
      findFirst: vi.fn(async ({ where }: any) => [...versions.values()].find((row) => row.capabilityId === where.capabilityId && row.version === where.version) ?? null),
    },
    projectCapabilityGrantRecord: {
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
  return { db, tx, capabilities, versions, grants };
}

async function created(fx = fixture()) {
  const result = await createExpertCapabilityDraft(createInput, fx.db);
  return { fx, result };
}

describe("专家能力库仓库", () => {
  it("创建能力草稿并使用 MD5(32) 标识，重复 key 拒绝", async () => {
    const { fx, result } = await created();
    expect(result.capabilityId).toMatch(/^[0-9a-f]{32}$/);
    expect(result.revision).toBe(1);
    expect(fx.capabilities.get(result.capabilityId)).toMatchObject({
      key: "analyze-metrics", status: "draft", draftRevision: 1, publishedVersion: 0,
    });
    await expect(createExpertCapabilityDraft(createInput, fx.db)).rejects.toMatchObject({ code: "capability_already_exists" });
  });

  it("保存草稿使用修订号 CAS，过期修订返回 null", async () => {
    const { fx, result } = await created();
    const saved = await saveExpertCapabilityDraft({
      spaceId: SPACE, capabilityId: result.capabilityId, expectedRevision: 1,
      name: "指标口径核验 v2", professionalSummary: "新说明", definition: definition(),
    }, fx.db);
    expect(saved).toMatchObject({ revision: 2 });
    await expect(saveExpertCapabilityDraft({
      spaceId: SPACE, capabilityId: result.capabilityId, expectedRevision: 1,
      name: "过期", professionalSummary: "过期", definition: definition(),
    }, fx.db)).resolves.toBeNull();
  });

  it("发布校验定义、写入不可变版本并更新发布版本", async () => {
    const { fx, result } = await created();
    const invalid = definition();
    invalid.source = undefined;
    await expect(publishExpertCapabilityVersion({
      spaceId: SPACE, capabilityId: result.capabilityId, expectedRevision: 1, expectedPublishedVersion: 0,
      definition: invalid, publishedAt: "2026-11-22T08:00:00.000Z",
    }, fx.db)).rejects.toMatchObject({ code: "capability_invalid_definition" });

    const published = await publishExpertCapabilityVersion({
      spaceId: SPACE, capabilityId: result.capabilityId, expectedRevision: 1, expectedPublishedVersion: 0,
      definition: definition(), publishedAt: "2026-11-22T08:00:00.000Z",
    }, fx.db);
    expect(published).toMatchObject({ version: 1 });
    expect(published.checksum).toMatch(/^[0-9a-f]{64}$/);
    expect(fx.versions.get(published.versionId)).toMatchObject({ capabilityId: result.capabilityId, version: 1 });
    expect(fx.capabilities.get(result.capabilityId)).toMatchObject({ status: "published", publishedVersion: 1 });
    const second = await publishExpertCapabilityVersion({
      spaceId: SPACE, capabilityId: result.capabilityId, expectedRevision: 1, expectedPublishedVersion: 1,
      definition: definition(), publishedAt: "2026-11-22T09:00:00.000Z",
    }, fx.db);
    expect(second.version).toBe(2);
  });

  it("授权项目使用精确版本，跨空间、额外插件与重复授权受控", async () => {
    const { fx, result } = await created();
    const published = await publishExpertCapabilityVersion({
      spaceId: SPACE, capabilityId: result.capabilityId, expectedRevision: 1, expectedPublishedVersion: 0,
      definition: definition(), publishedAt: "2026-11-22T08:00:00.000Z",
    }, fx.db);
    const grant = await grantExpertCapabilityToProject({
      projectId: PROJECT, capabilityId: result.capabilityId, capabilityVersionId: published.versionId,
      pluginKeys: ["analytics"], actorUserId: "user_owner",
    }, fx.db);
    expect(grant).toMatchObject({ created: true, status: "active" });
    const again = await grantExpertCapabilityToProject({
      projectId: PROJECT, capabilityId: result.capabilityId, capabilityVersionId: published.versionId,
      pluginKeys: ["analytics"], actorUserId: "user_owner",
    }, fx.db);
    expect(again).toMatchObject({ grantId: grant.grantId, created: false });
    await expect(grantExpertCapabilityToProject({
      projectId: PROJECT, capabilityId: result.capabilityId, capabilityVersionId: published.versionId,
      pluginKeys: ["other"], actorUserId: "user_owner",
    }, fx.db)).rejects.toMatchObject({ code: "capability_invalid_plugin_grant" });

    const cross = fixture("space:company:company_2");
    await expect(grantExpertCapabilityToProject({
      projectId: PROJECT, capabilityId: result.capabilityId, capabilityVersionId: published.versionId,
      pluginKeys: ["analytics"], actorUserId: "user_owner",
    }, cross.db)).rejects.toMatchObject({ code: "capability_project_space_mismatch" });

    expect((await readExpertCapabilityGrant({ projectId: PROJECT, capabilityId: result.capabilityId, capabilityVersionId: published.versionId }, fx.db))?.status).toBe("active");
    expect(await revokeExpertCapabilityGrant({ projectId: PROJECT, capabilityId: result.capabilityId, capabilityVersionId: published.versionId, actorUserId: "user_owner" }, fx.db)).toBe(true);
    expect((await readExpertCapabilityGrant({ projectId: PROJECT, capabilityId: result.capabilityId, capabilityVersionId: published.versionId }, fx.db))?.status).toBe("revoked");
  });

  it("新版本发布不改变已授权旧版本，读取与列表按空间隔离", async () => {
    const { fx, result } = await created();
    const v1 = await publishExpertCapabilityVersion({
      spaceId: SPACE, capabilityId: result.capabilityId, expectedRevision: 1, expectedPublishedVersion: 0,
      definition: definition(), publishedAt: "2026-11-22T08:00:00.000Z",
    }, fx.db);
    await grantExpertCapabilityToProject({ projectId: PROJECT, capabilityId: result.capabilityId, capabilityVersionId: v1.versionId, pluginKeys: ["analytics"], actorUserId: "user_owner" }, fx.db);
    const v2 = await publishExpertCapabilityVersion({
      spaceId: SPACE, capabilityId: result.capabilityId, expectedRevision: 1, expectedPublishedVersion: 1,
      definition: definition(), publishedAt: "2026-11-22T09:00:00.000Z",
    }, fx.db);
    expect(v2.version).toBe(2);
    expect((await readExpertCapabilityGrant({ projectId: PROJECT, capabilityId: result.capabilityId, capabilityVersionId: v1.versionId }, fx.db))?.status).toBe("active");
    expect((await readExpertCapability({ spaceId: SPACE, capabilityId: result.capabilityId }, fx.db))?.publishedVersion).toBe(2);
    expect((await listExpertCapabilities({ spaceId: SPACE }, fx.db)).map((item) => item.id)).toEqual([result.capabilityId]);
    expect(await listExpertCapabilities({ spaceId: "space:other" }, fx.db)).toEqual([]);
  });
});
