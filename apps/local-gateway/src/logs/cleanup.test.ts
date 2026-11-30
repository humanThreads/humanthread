import { describe, expect, it, vi } from "vitest";

import {
  DEFAULT_CLEANUP_POLICY,
  executeLogCleanup,
  isWithinCleanupWindow,
  parseCleanupPolicy,
  planLogCleanup,
  type LogAttemptMeta,
} from "./cleanup";

const now = new Date("2026-11-04T03:00:00.000Z");

function attempt(overrides: Partial<LogAttemptMeta> & { attemptKey: string }): LogAttemptMeta {
  return {
    taskShortId: "HT100001",
    projectSlug: "demo",
    path: `/logs/${"a".repeat(32)}/demo/HT100001/attempt-1/worker.jsonl`,
    bytes: 1024,
    files: 1,
    startedAt: "2026-11-01T00:00:00.000Z",
    endedAt: "2026-11-01T01:00:00.000Z",
    state: "completed",
    archived: false,
    ...overrides,
  };
}

describe("log cleanup policy", () => {
  it("defaults to 30 days, 20GiB per project and 3 attempts per task", () => {
    expect(DEFAULT_CLEANUP_POLICY).toMatchObject({
      retentionDays: 30,
      projectCapacityBytes: 20 * 1024 ** 3,
      keepAttemptsPerTask: 3,
    });
  });

  it("rejects invalid policy values", () => {
    expect(() => parseCleanupPolicy({ retentionDays: 0 })).toThrowError(
      expect.objectContaining({ code: "cleanup_policy_invalid" }),
    );
    expect(() => parseCleanupPolicy({ projectCapacityBytes: -1 })).toThrowError(
      expect.objectContaining({ code: "cleanup_policy_invalid" }),
    );
    expect(() => parseCleanupPolicy({ keepAttemptsPerTask: 0 })).toThrowError(
      expect.objectContaining({ code: "cleanup_policy_invalid" }),
    );
    expect(() => parseCleanupPolicy({ window: { start: "25:00", end: "04:00" } })).toThrowError(
      expect.objectContaining({ code: "cleanup_policy_invalid" }),
    );
  });

  it("recognises the maintenance window across midnight", () => {
    const window = { start: "02:00", end: "04:00" };
    expect(isWithinCleanupWindow(new Date("2026-11-04T03:00:00"), window)).toBe(true);
    expect(isWithinCleanupWindow(new Date("2026-11-04T05:00:00"), window)).toBe(false);
    expect(isWithinCleanupWindow(new Date("2026-11-04T23:30:00"), { start: "23:00", end: "01:00" })).toBe(true);
    expect(isWithinCleanupWindow(new Date("2026-11-04T00:30:00"), { start: "23:00", end: "01:00" })).toBe(true);
  });
});

describe("log cleanup planning", () => {
  it("skips the running attempt and never plans its files", () => {
    const plan = planLogCleanup({
      now,
      policy: { ...DEFAULT_CLEANUP_POLICY, retentionDays: 1 },
      attempts: [attempt({ attemptKey: "run" }), attempt({ attemptKey: "old", startedAt: "2026-09-01T00:00:00.000Z", endedAt: "2026-09-01T01:00:00.000Z" })],
      runningAttemptKeys: ["run"],
    });
    expect(plan.skipped).toContainEqual({ attemptKey: "run", reason: "running" });
    expect(plan.candidates.map((candidate) => candidate.attemptKey)).toEqual(["old"]);
    expect(plan.candidates[0]).toMatchObject({ reason: "retention", action: "delete" });
  });

  it("keeps only the newest N attempts per task", () => {
    const attempts = Array.from({ length: 5 }, (_, index) => attempt({
      attemptKey: `attempt-${index + 1}`,
      startedAt: `2026-10-0${index + 1}T00:00:00.000Z`,
      endedAt: `2026-10-0${index + 1}T01:00:00.000Z`,
    }));
    const plan = planLogCleanup({
      now,
      policy: { ...DEFAULT_CLEANUP_POLICY, keepAttemptsPerTask: 2, retentionDays: 365 },
      attempts,
    });
    expect(plan.candidates.map((candidate) => candidate.attemptKey).sort())
      .toEqual(["attempt-1", "attempt-2", "attempt-3"]);
    expect(plan.candidates.every((candidate) => candidate.reason === "attempt_retention")).toBe(true);
  });

  it("trims the oldest attempts of a project that exceeds its capacity", () => {
    const attempts = Array.from({ length: 4 }, (_, index) => attempt({
      attemptKey: `cap-${index + 1}`,
      startedAt: `2026-10-0${index + 1}T00:00:00.000Z`,
      endedAt: `2026-10-0${index + 1}T01:00:00.000Z`,
      bytes: 600,
    }));
    const plan = planLogCleanup({
      now,
      policy: {
        ...DEFAULT_CLEANUP_POLICY,
        retentionDays: 365,
        keepAttemptsPerTask: 10,
        projectCapacityBytes: 1000,
      },
      attempts,
    });
    expect(plan.candidates.map((candidate) => candidate.attemptKey)).toEqual(["cap-1", "cap-2", "cap-3"]);
    expect(plan.candidates.every((candidate) => candidate.reason === "capacity")).toBe(true);
  });

  it("archives before deleting when a cold archive prefix is configured", () => {
    const plan = planLogCleanup({
      now,
      policy: {
        ...DEFAULT_CLEANUP_POLICY,
        retentionDays: 1,
        coldArchivePrefix: "s3://cold/gateway",
      },
      attempts: [attempt({
        attemptKey: "old",
        startedAt: "2026-09-01T00:00:00.000Z",
        endedAt: "2026-09-01T01:00:00.000Z",
      })],
    });
    expect(plan.candidates[0]).toMatchObject({
      action: "archive_delete",
      reason: "retention",
      archiveTarget: `s3://cold/gateway${plan.candidates[0]!.path}`,
    });
  });

  it("summarises affected tasks, bytes and the oldest candidate", () => {
    const plan = planLogCleanup({
      now,
      policy: { ...DEFAULT_CLEANUP_POLICY, retentionDays: 1 },
      attempts: [
        attempt({ attemptKey: "old-a", startedAt: "2026-08-01T00:00:00.000Z", endedAt: "2026-08-01T01:00:00.000Z" }),
        attempt({ attemptKey: "old-b", taskShortId: "HT100002", startedAt: "2026-09-01T00:00:00.000Z", endedAt: "2026-09-01T01:00:00.000Z" }),
      ],
    });
    expect(plan).toMatchObject({ plannedBytes: 2048, affectedTasks: 2, affectedProjects: 1 });
    expect(plan.oldestAt).toBe("2026-08-01T00:00:00.000Z");
  });
});

describe("log cleanup execution", () => {
  const policy = { ...DEFAULT_CLEANUP_POLICY, retentionDays: 1 };

  function plan() {
    return planLogCleanup({
      now,
      policy,
      attempts: [
        attempt({ attemptKey: "old", startedAt: "2026-09-01T00:00:00.000Z", endedAt: "2026-09-01T01:00:00.000Z" }),
        attempt({ attemptKey: "live", taskShortId: "HT100002" }),
      ],
      runningAttemptKeys: ["live"],
    });
  }

  it("archives first and only then deletes, recording an audit entry", async () => {
    const order: string[] = [];
    const audits: unknown[] = [];
    const result = await executeLogCleanup({
      cleanupId: "cleanup-1",
      scope: "project:demo",
      policy,
      plan: plan(),
      operator: "admin",
      dryRun: false,
      priorCleanupIds: [],
      archive: async () => { order.push("archive"); },
      remove: async () => { order.push("remove"); },
      recordAudit: async (entry) => { audits.push(entry); },
    });
    expect(result).toMatchObject({ ok: true, deletedBytes: 1024, archived: false });
    expect(order).toEqual(["remove"]);
    expect(audits[0]).toMatchObject({ cleanupId: "cleanup-1", operator: "admin", status: "completed" });
  });

  it("never deletes an item whose archive failed and reports a partial run", async () => {
    const remove = vi.fn(async () => undefined);
    const result = await executeLogCleanup({
      cleanupId: "cleanup-2",
      scope: "project:demo",
      policy: policy,
      plan: planLogCleanup({
        now,
        policy: { ...policy, coldArchivePrefix: "s3://cold" },
        attempts: [attempt({ attemptKey: "old", startedAt: "2026-09-01T00:00:00.000Z", endedAt: "2026-09-01T01:00:00.000Z" })],
      }),
      operator: "admin",
      dryRun: false,
      priorCleanupIds: [],
      archive: async () => { throw new Error("archive unavailable"); },
      remove,
      recordAudit: async () => undefined,
    });
    expect(remove).not.toHaveBeenCalled();
    expect(result).toMatchObject({ ok: false, status: "partial" });
    expect(result.items[0]).toMatchObject({ status: "failed", error: "archive_failed" });
  });

  it("is idempotent per cleanupId and records dry runs without deleting", async () => {
    const remove = vi.fn(async () => undefined);
    const duplicate = await executeLogCleanup({
      cleanupId: "cleanup-3",
      scope: "project:demo",
      policy,
      plan: plan(),
      operator: "admin",
      dryRun: false,
      priorCleanupIds: ["cleanup-3"],
      archive: async () => undefined,
      remove,
      recordAudit: async () => undefined,
    });
    expect(duplicate).toMatchObject({ ok: false, code: "cleanup_duplicate" });
    expect(remove).not.toHaveBeenCalled();

    const audits: unknown[] = [];
    const dryRun = await executeLogCleanup({
      cleanupId: "cleanup-4",
      scope: "project:demo",
      policy,
      plan: plan(),
      operator: "admin",
      dryRun: true,
      priorCleanupIds: [],
      archive: async () => undefined,
      remove,
      recordAudit: async (entry) => { audits.push(entry); },
    });
    expect(dryRun).toMatchObject({ ok: true, status: "dry_run", deletedBytes: 0 });
    expect(remove).not.toHaveBeenCalled();
    expect(audits[0]).toMatchObject({ status: "dry_run" });
  });
});
