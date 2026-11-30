import { describe, expect, it, vi } from "vitest";

import {
  rollbackVersion,
  rolloutVersion,
  type RolloutSlotState,
  type VersionRolloutPort,
} from "./rollout";
import { parseVersionRef, type VersionRef } from "./types";

const OLD_DIGEST = `sha256:${"1".repeat(64)}`;
const NEW_DIGEST = `sha256:${"2".repeat(64)}`;

function agentRef(version: string, digest: string): VersionRef {
  return parseVersionRef({
    kind: "agent",
    version,
    digest,
    signature: "c2lnbmF0dXJlLXJvbGxvdXQ=",
    compatibility: ">=0.1.0 <0.3.0",
  });
}

const OLD_VERSION = agentRef("codex@1.0.0", OLD_DIGEST);
const NEW_VERSION = agentRef("codex@2.0.0", NEW_DIGEST);

function slot(overrides: Partial<RolloutSlotState> & { slotId: string }): RolloutSlotState {
  return {
    lifecycle: "idle",
    cleanup: "completed",
    compatible: true,
    current: { agent: OLD_VERSION },
    ...overrides,
  };
}

function port(slots: readonly RolloutSlotState[]) {
  return {
    listSlots: vi.fn(() => slots),
    applyVersion: vi.fn(async () => undefined),
    healthProbe: vi.fn(async () => true),
    rollback: vi.fn(async () => undefined),
  } satisfies VersionRolloutPort;
}

describe("版本滚动维护", () => {
  it("只对空闲且清理完成的槽位滚动，运行中/清理中/不兼容槽位跳过", async () => {
    const slots = [
      slot({ slotId: "slot-idle-1" }),
      slot({ slotId: "slot-running", lifecycle: "running" }),
      slot({ slotId: "slot-cleanup-pending", cleanup: "pending" }),
      slot({ slotId: "slot-cleanup-failed", cleanup: "failed" }),
      slot({ slotId: "slot-incompatible", compatible: false }),
    ];
    const dependencies = port(slots);
    const plan = await rolloutVersion({
      version: NEW_VERSION,
      idleSlotsOnly: true,
      keepCompatibleSlots: 0,
    }, dependencies, { now: () => new Date("2026-11-04T01:00:00.000Z") });

    expect(plan.status).toBe("applied");
    expect(plan.appliedSlotIds).toEqual(["slot-idle-1"]);
    expect(plan.keptSlotIds).toEqual([]);
    expect(plan.skipped).toEqual([
      { slotId: "slot-running", reason: "running_task" },
      { slotId: "slot-cleanup-pending", reason: "cleanup_pending" },
      { slotId: "slot-cleanup-failed", reason: "cleanup_failed" },
      { slotId: "slot-incompatible", reason: "incompatible" },
    ]);
    expect(dependencies.applyVersion).toHaveBeenCalledTimes(1);
    expect(dependencies.applyVersion).toHaveBeenCalledWith({ slotIds: ["slot-idle-1"], version: NEW_VERSION });
    expect(dependencies.healthProbe).toHaveBeenCalledWith({ slotIds: ["slot-idle-1"], version: NEW_VERSION });
  });

  it("运行中任务不换版本；无空闲清理完成槽位时返回稳定码", async () => {
    const dependencies = port([
      slot({ slotId: "slot-running", lifecycle: "running" }),
      slot({ slotId: "slot-cleaning", cleanup: "pending" }),
    ]);
    const plan = await rolloutVersion({ version: NEW_VERSION, idleSlotsOnly: true }, dependencies);
    expect(plan.status).toBe("no_op");
    expect(plan.code).toBe("version_rollout_no_idle_slots");
    expect(plan.appliedSlotIds).toEqual([]);
    expect(plan.skipped.map((item) => item.reason)).toEqual(["running_task", "cleanup_pending"]);
    expect(dependencies.applyVersion).not.toHaveBeenCalled();
  });

  it("滚动期间至少保留一个兼容槽位", async () => {
    const dependencies = port([
      slot({ slotId: "slot-a" }),
      slot({ slotId: "slot-b" }),
      slot({ slotId: "slot-c" }),
    ]);
    const plan = await rolloutVersion({
      version: NEW_VERSION,
      idleSlotsOnly: true,
      keepCompatibleSlots: 1,
    }, dependencies);
    expect(plan.appliedSlotIds).toEqual(["slot-a", "slot-b"]);
    expect(plan.keptSlotIds).toEqual(["slot-c"]);
    expect(plan.skipped).toContainEqual({ slotId: "slot-c", reason: "keep_compatible" });
    expect(dependencies.applyVersion).toHaveBeenCalledWith({ slotIds: ["slot-a", "slot-b"], version: NEW_VERSION });
  });

  it("健康探测失败时回滚到上一固定 digest", async () => {
    const dependencies = port([slot({ slotId: "slot-idle-1" })]);
    dependencies.healthProbe.mockResolvedValue(false);
    const plan = await rolloutVersion({
      version: NEW_VERSION,
      previousVersion: OLD_VERSION,
      idleSlotsOnly: true,
      keepCompatibleSlots: 0,
    }, dependencies);
    expect(plan.status).toBe("rolled_back");
    expect(plan.rolledBack).toBe(true);
    expect(plan.code).toBe("version_health_probe_failed");
    expect(plan.appliedSlotIds).toEqual([]);
    expect(dependencies.rollback).toHaveBeenCalledWith({
      slotIds: ["slot-idle-1"],
      version: OLD_VERSION,
      reason: "version_health_probe_failed",
    });
  });

  it("探测失败且无上一版本可回滚时拒绝开始滚动", async () => {
    const dependencies = port([slot({ slotId: "slot-idle-1", current: {} })]);
    await expect(rolloutVersion({
      version: NEW_VERSION,
      idleSlotsOnly: true,
      keepCompatibleSlots: 0,
    }, dependencies)).rejects.toMatchObject({ code: "version_rollback_target_missing" });
    expect(dependencies.applyVersion).not.toHaveBeenCalled();
  });

  it("不允许非空闲滚动，任务中不热换版本", async () => {
    const dependencies = port([slot({ slotId: "slot-a" })]);
    await expect(rolloutVersion({
      version: NEW_VERSION,
      idleSlotsOnly: false as unknown as true,
    }, dependencies)).rejects.toMatchObject({ code: "version_rollout_idle_required" });
    expect(dependencies.applyVersion).not.toHaveBeenCalled();
  });

  it("保留槽位数不小于候选槽位时不下发滚动", async () => {
    const dependencies = port([slot({ slotId: "slot-a" })]);
    const plan = await rolloutVersion({
      version: NEW_VERSION,
      idleSlotsOnly: true,
      keepCompatibleSlots: 2,
    }, dependencies);
    expect(plan.status).toBe("no_op");
    expect(plan.code).toBe("version_rollout_no_candidate_slots");
    expect(dependencies.applyVersion).not.toHaveBeenCalled();
  });

  it("显式回滚要求目标槽位与原因", async () => {
    const dependencies = port([slot({ slotId: "slot-a" })]);
    await expect(rollbackVersion({
      version: OLD_VERSION,
      slotIds: [],
      reason: "manual",
    }, dependencies)).rejects.toMatchObject({ code: "version_rollback_slots_required" });
    await expect(rollbackVersion({
      version: OLD_VERSION,
      slotIds: ["slot-a"],
      reason: "  ",
    }, dependencies)).rejects.toMatchObject({ code: "version_rollback_reason_required" });

    const result = await rollbackVersion({
      version: OLD_VERSION,
      slotIds: ["slot-a"],
      reason: "manual",
    }, dependencies, { now: () => new Date("2026-11-04T02:00:00.000Z") });
    expect(result).toMatchObject({
      version: OLD_VERSION,
      slotIds: ["slot-a"],
      reason: "manual",
      rolledBackAt: "2026-11-04T02:00:00.000Z",
    });
    expect(dependencies.rollback).toHaveBeenCalledWith({
      slotIds: ["slot-a"],
      version: OLD_VERSION,
      reason: "manual",
    });
  });
});
