import { createHash } from "node:crypto";

export interface LegacyScheduledPlan {
  id: string;
  projectId: string;
  name: string;
  cron: string;
  timezone: string;
  contentMode: string;
  contentMarkdown: string;
  loopBindingId: string;
  cursor: string;
  nextRunAt: string;
  misfirePolicy: "skip" | "run_once";
  status: "active" | "paused" | "disabled";
}

export interface MigratedTaskSchedule {
  taskId: string;
  scheduleId: string;
  cron: string;
  timezone: string;
  nextRunAt: string;
  status: "active" | "disabled";
}

export interface ScheduleMigrationPlan {
  migrationId: string;
  legacyPlan: LegacyScheduledPlan;
  target: MigratedTaskSchedule;
  triggerKey: string;
  misfirePolicy: LegacyScheduledPlan["misfirePolicy"];
  rollbackSnapshot: LegacyScheduledPlan;
}

export interface ScheduleTriggerObservation {
  key: string;
  source: "old_loop" | "new_schedule";
}

export interface ScheduleMigrationVerification {
  ok: boolean;
  duplicates: string[];
  unexpected: string[];
  missing: string[];
}

const digest = (parts: readonly string[]): string => createHash("md5").update(parts.join("\0")).digest("hex");

function text(value: unknown, field: string): string {
  if (typeof value !== "string" || !value.trim()) throw new Error(`schedule_migration_invalid: ${field}`);
  return value.trim();
}

export function planScheduleMigration(input: {
  legacyPlan: LegacyScheduledPlan;
  target: { taskId: string; scheduleId: string };
  now: string;
}): ScheduleMigrationPlan {
  const legacy = input.legacyPlan;
  const projectId = text(legacy.projectId, "projectId");
  const legacyId = text(legacy.id, "legacyPlan.id");
  const taskId = text(input.target.taskId, "target.taskId");
  const scheduleId = text(input.target.scheduleId, "target.scheduleId");
  if (Number.isNaN(Date.parse(legacy.nextRunAt)) || Number.isNaN(Date.parse(input.now))) {
    throw new Error("schedule_migration_invalid: nextRunAt/now");
  }
  const migrationId = digest(["humanthread.schedule.migration", projectId, legacyId, scheduleId]);
  const triggerKey = digest(["humanthread.schedule.migration.trigger", projectId, legacyId, legacy.nextRunAt]);
  const legacyDisabled: LegacyScheduledPlan = { ...legacy, status: "disabled" };
  return {
    migrationId,
    legacyPlan: legacyDisabled,
    target: {
      taskId, scheduleId,
      cron: text(legacy.cron, "cron"), timezone: text(legacy.timezone, "timezone"),
      nextRunAt: legacy.nextRunAt, status: "active",
    },
    triggerKey,
    misfirePolicy: legacy.misfirePolicy,
    rollbackSnapshot: { ...legacy, status: "active" },
  };
}

export function verifyScheduleMigration(
  plan: ScheduleMigrationPlan,
  triggers: readonly ScheduleTriggerObservation[],
): ScheduleMigrationVerification {
  const keys = triggers.map((trigger) => trigger.key);
  const duplicates = [...new Set(keys.filter((key, index) => keys.indexOf(key) !== index))];
  const expected = new Set([plan.triggerKey]);
  const unexpected = [...new Set(keys.filter((key) => !expected.has(key)))];
  const missing = expected.has(plan.triggerKey) && keys.includes(plan.triggerKey) ? [] : [plan.triggerKey];
  return { ok: duplicates.length === 0 && unexpected.length === 0 && missing.length === 0, duplicates, unexpected, missing };
}

export function rollbackScheduleMigration(plan: ScheduleMigrationPlan): {
  legacyPlan: LegacyScheduledPlan;
  target: MigratedTaskSchedule;
  reason: "rollback";
} {
  return {
    legacyPlan: { ...plan.rollbackSnapshot, status: "active" },
    target: { ...plan.target, status: "disabled" },
    reason: "rollback",
  };
}
