import { describe, expect, it } from "vitest";
import {
  planReleaseMigration,
  rollbackReleaseMigration,
  verifyReleaseMigration,
  type LegacyReleasePlan,
} from "./release-migration";

const legacy = (overrides: Partial<LegacyReleasePlan> = {}): LegacyReleasePlan => ({
  id: "release-1",
  projectId: "project_1",
  name: "临时发布计划",
  status: "succeeded",
  snapshot: [{ taskId: "task-1", taskBranch: "task-1" }, { taskId: "task-2", taskBranch: "task-2" }],
  loopRunId: "loop-run-1",
  autoReady: true,
  automationGrantIds: ["grant-1"],
  externalReceipts: [
    { id: "receipt-1", kind: "git-push", status: "succeeded" },
    { id: "receipt-2", kind: "deploy", status: "succeeded" },
  ],
  ...overrides,
});

const plan = (overrides: Partial<LegacyReleasePlan> = {}) => planReleaseMigration({
  legacyPlan: legacy(overrides),
  target: { releaseId: "release-2", contractVersion: 2 },
  now: "2026-11-22T08:00:00.000Z",
});

describe("发布计划迁移", () => {
  it("保留快照与回执，自动就绪改为显式 ready，旧计划停用", () => {
    const migration = plan();
    expect(migration.migrationId).toMatch(/^[0-9a-f]{32}$/);
    expect(migration.target).toMatchObject({ releaseId: "release-2", contractVersion: 2, status: "ready" });
    expect(migration.target.snapshot).toEqual(legacy().snapshot);
    expect(migration.legacyPlan.status).toBe("disabled");
    expect(migration.autoReady).toBe(false);
    expect(migration.externalReceipts).toEqual(legacy().externalReceipts);
    expect(migration.blockers).toEqual([]);
  });

  it("待处理/失败回执或旧发布仍在运行时阻塞迁移", () => {
    const pending = plan({
      externalReceipts: [
        { id: "receipt-1", kind: "git-push", status: "succeeded" },
        { id: "receipt-2", kind: "deploy", status: "pending" },
      ],
    });
    expect(pending.target.status).toBe("draft");
    expect(pending.blockers).toContain("external_receipt_pending:receipt-2");
    const running = plan({ status: "running" });
    expect(running.blockers).toContain("legacy_release_running");
  });

  it("只允许目标发布一次，旧计划发布或重复发布校验失败", () => {
    const migration = plan();
    expect(verifyReleaseMigration(migration, { publishEvents: [{ releaseId: "release-2", source: "target" }] }))
      .toMatchObject({ ok: true, duplicates: [], unexpected: [] });
    expect(verifyReleaseMigration(migration, { publishEvents: [
      { releaseId: "release-2", source: "target" },
      { releaseId: "release-2", source: "target" },
    ] })).toMatchObject({ ok: false, duplicates: ["release-2"] });
    expect(verifyReleaseMigration(migration, { publishEvents: [{ releaseId: "release-1", source: "legacy" }] }))
      .toMatchObject({ ok: false, unexpected: ["release-1"] });
  });

  it("回滚恢复旧计划并停用新合同", () => {
    const rollback = rollbackReleaseMigration(plan());
    expect(rollback.legacyPlan).toMatchObject({ id: "release-1", status: "succeeded" });
    expect(rollback.target.status).toBe("disabled");
    expect(rollback.reason).toBe("rollback");
  });
});
