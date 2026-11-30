import { describe, expect, it } from "vitest";
import {
  planScheduleMigration,
  rollbackScheduleMigration,
  verifyScheduleMigration,
  type LegacyScheduledPlan,
} from "./schedule-migration";

const legacy = (): LegacyScheduledPlan => ({
  id: "plan-1",
  projectId: "project_1",
  name: "每日经营日报",
  cron: "0 9 * * *",
  timezone: "Asia/Shanghai",
  contentMode: "markdown",
  contentMarkdown: "汇总昨日核心指标",
  loopBindingId: "binding-1",
  cursor: "slot-20261122",
  nextRunAt: "2026-11-23T01:00:00.000Z",
  misfirePolicy: "run_once",
  status: "active",
});

const plan = () => planScheduleMigration({
  legacyPlan: legacy(),
  target: { taskId: "task-1", scheduleId: "schedule-1" },
  now: "2026-11-22T08:00:00.000Z",
});

describe("项目排期迁移", () => {
  it("保留 cron/时区/补跑策略并生成确定性触发身份", () => {
    const first = plan();
    const second = plan();
    expect(first.migrationId).toMatch(/^[0-9a-f]{32}$/);
    expect(second.migrationId).toBe(first.migrationId);
    expect(first.triggerKey).toMatch(/^[0-9a-f]{32}$/);
    expect(first.target).toMatchObject({ taskId: "task-1", scheduleId: "schedule-1", cron: "0 9 * * *", timezone: "Asia/Shanghai" });
    expect(first.legacyPlan.status).toBe("disabled");
    expect(first.legacyPlan.nextRunAt).toBe("2026-11-23T01:00:00.000Z");
    expect(first.misfirePolicy).toBe("run_once");
    expect(first.target.nextRunAt).toBe("2026-11-23T01:00:00.000Z");
  });

  it("触发身份重复、旧 Loop 触发未停或多触发时校验失败", () => {
    const migration = plan();
    expect(verifyScheduleMigration(migration, [{ key: migration.triggerKey, source: "new_schedule" }]))
      .toMatchObject({ ok: true, duplicates: [], unexpected: [] });
    expect(verifyScheduleMigration(migration, [
      { key: migration.triggerKey, source: "new_schedule" },
      { key: migration.triggerKey, source: "new_schedule" },
    ])).toMatchObject({ ok: false, duplicates: [migration.triggerKey] });
    expect(verifyScheduleMigration(migration, [{ key: "old-loop-trigger", source: "old_loop" }]))
      .toMatchObject({ ok: false, unexpected: ["old-loop-trigger"] });
  });

  it("回滚恢复旧计划并停用新排期", () => {
    const migration = plan();
    const rollback = rollbackScheduleMigration(migration);
    expect(rollback.legacyPlan).toMatchObject({ id: "plan-1", status: "active", nextRunAt: "2026-11-23T01:00:00.000Z" });
    expect(rollback.target.status).toBe("disabled");
    expect(rollback.reason).toBe("rollback");
  });

  it("同一旧计划重复迁移保持同一身份和同一回滚快照", () => {
    const first = plan();
    const second = plan();
    expect(second.rollbackSnapshot).toEqual(first.rollbackSnapshot);
    expect(second.triggerKey).toBe(first.triggerKey);
  });
});
