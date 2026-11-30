import { describe, expect, it } from "vitest";
import {
  planLegacyLoopMigration,
  rollbackLegacyLoopMigration,
  verifyLegacyLoopMigration,
  type LegacyLoopDefinition,
} from "./legacy-loop-migration";

const definition = (): LegacyLoopDefinition => ({
  id: "loop_1",
  versionId: "loop_version_3",
  projectId: "project_1",
  name: "章节生产",
  status: "published",
  roles: [
    { key: "planner", name: "策划", kind: "agent" },
    { key: "writer", name: "写作", kind: "agent" },
    { key: "owner", name: "负责人", kind: "human" },
  ],
  nodes: [
    { key: "outline", name: "卷纲规划", kind: "agent", roleKey: "planner", dependsOn: [], inputs: [], outputs: ["outline"], promptRef: "prompt-outline" },
    { key: "write", name: "章节写作", kind: "agent", roleKey: "writer", dependsOn: ["outline"], inputs: ["outline"], outputs: ["chapter"] },
    { key: "review", name: "人工审核", kind: "gate", roleKey: "owner", dependsOn: ["write"], inputs: ["chapter"], outputs: [] },
    { key: "publish", name: "发布", kind: "platform", dependsOn: ["review"], inputs: [], outputs: [] },
  ],
  bindings: [{ id: "binding-1", status: "enabled" }],
});

const plan = () => planLegacyLoopMigration({ definition: definition(), now: "2026-11-22T08:00:00.000Z" });

describe("旧 Loop 与团队配置迁移", () => {
  it("把专业节点迁为能力草稿、门禁迁为验收政策、副作用列为阻塞", () => {
    const migration = plan();
    expect(migration.sourceDigest).toMatch(/^[a-f0-9]{64}$/);
    expect(migration.capabilities.map((item) => item.sourceNodeKey)).toEqual(["outline", "write"]);
    expect(migration.capabilities[0]).toMatchObject({ sourceNodeKey: "outline", name: "卷纲规划", kind: "capability" });
    expect(migration.policies).toEqual([expect.objectContaining({ sourceNodeKey: "review", kind: "acceptance_policy" })]);
    expect(migration.blocked).toEqual([expect.objectContaining({ sourceNodeKey: "publish", reason: "external_side_effect" })]);
    expect(migration.roster.roles.map((role) => role.key)).toEqual(["planner", "writer", "owner"]);
    expect(migration.history).toMatchObject({ versionId: "loop_version_3", readOnly: true });
    expect(migration.writeDisabled).toBe(true);
  });

  it("同一源版本重复迁移保持身份与映射，不产生副本", () => {
    const first = plan();
    const second = plan();
    expect(second.migrationId).toBe(first.migrationId);
    expect(second.capabilities).toEqual(first.capabilities);
    expect(verifyLegacyLoopMigration(first, { existingCapabilityIds: [] })).toMatchObject({ ok: true, duplicates: [] });
    expect(verifyLegacyLoopMigration(first, { existingCapabilityIds: [first.capabilities[0]!.id] }))
      .toMatchObject({ ok: false, duplicates: [first.capabilities[0]!.id] });
  });

  it("回滚恢复旧写入口并停止新映射", () => {
    const rollback = rollbackLegacyLoopMigration(plan());
    expect(rollback.legacyStatus).toBe("published");
    expect(rollback.writeDisabled).toBe(false);
    expect(rollback.reason).toBe("rollback");
  });
});
