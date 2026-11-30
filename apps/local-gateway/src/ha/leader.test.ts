import { describe, expect, it } from "vitest";

import {
  CRITICAL_LEADER_OPERATIONS,
  createLeaderCoordinator,
  isLeaderCriticalOperation,
} from "./leader";
import { createMemoryLeaseRedis, createUnavailableLeaseRedis } from "./lease";
import { createMemorySharedGatewayState } from "./shared-state";

const GROUP = "a".repeat(32);
const START = new Date("2026-10-27T10:00:00.000Z");

function milliseconds(offsetMs: number): Date {
  return new Date(START.getTime() + offsetMs);
}

function fixture() {
  const clock = { now: START };
  const redis = createMemoryLeaseRedis({ now: () => clock.now });
  const sharedState = createMemorySharedGatewayState();
  const coordinator = (nodeId: string) => createLeaderCoordinator({
    groupId: GROUP,
    nodeId,
    redis,
    sharedState,
    now: () => clock.now,
  });
  return { clock, redis, sharedState, coordinator, a1: coordinator("node-a1"), a2: coordinator("node-a2") };
}

describe("gateway leader coordinator", () => {
  it("rejects every critical mutation without the current leader fence", async () => {
    const { clock, a1, a2 } = fixture();
    const oldLeader = await a1.acquire({ groupId: GROUP, nodeId: "node-a1", now: clock.now });
    expect(oldLeader.role).toBe("leader");
    for (const operation of CRITICAL_LEADER_OPERATIONS) {
      await expect(oldLeader.guard.assertLeader({
        groupId: GROUP,
        epoch: oldLeader.epoch,
        operation,
      })).resolves.toBeUndefined();
    }

    // A1 dies: its lease expires and the confirmation window elapses.
    clock.now = milliseconds(31_000);
    const newLeader = await a2.takeOver({
      groupId: GROUP,
      nodeId: "node-a2",
      afterWindowMs: 30_000,
      now: clock.now,
    });
    expect(newLeader.role).toBe("leader");
    expect(newLeader.epoch).toBeGreaterThan(oldLeader.epoch);

    for (const operation of CRITICAL_LEADER_OPERATIONS) {
      await expect(oldLeader.guard.assertLeader({
        groupId: GROUP,
        epoch: oldLeader.epoch,
        operation,
      })).rejects.toMatchObject({ code: "gateway_fenced" });
      await expect(newLeader.guard.assertLeader({
        groupId: GROUP,
        epoch: newLeader.epoch,
        operation,
      })).resolves.toBeUndefined();
    }
  });

  it("does not elect a new leader while Redis is unavailable", async () => {
    const { a1, a2 } = fixture();
    await a1.acquire({ now: START });

    const unavailable = createUnavailableLeaseRedis();
    await expect(a2.electWithRedis({ redis: unavailable, now: START }))
      .resolves.toMatchObject({ role: "none", reason: "lease_unavailable" });
    expect(a2.current().role).toBe("none");
    // The surviving leader keeps its lease because no new epoch was issued.
    await expect(a1.guard.assertLeader({ groupId: GROUP, epoch: 1, operation: "dispatch" }))
      .resolves.toBeUndefined();
  });

  it("keeps the old leader standby after recovery and never switches back automatically", async () => {
    const { clock, sharedState, a1, a2 } = fixture();
    const oldLeader = await a1.acquire({ now: clock.now, endpointHint: "http://192.0.2.10:43180" });
    clock.now = milliseconds(31_000);
    const newLeader = await a2.takeOver({
      afterWindowMs: 30_000,
      now: clock.now,
      endpointHint: "http://192.0.2.10:43180",
    });
    expect(newLeader.epoch).toBeGreaterThan(oldLeader.epoch);

    // A1 restarts after the takeover: it must rejoin as standby, not preempt A2.
    const recovered = await a1.rejoinAsStandby({ now: clock.now });
    expect(recovered.role).toBe("standby");
    expect(recovered.epoch).toBe(newLeader.epoch);
    expect(await a1.acquire({ now: clock.now })).toMatchObject({ role: "standby" });
    await expect(recovered.guard.assertLeader({ groupId: GROUP, epoch: recovered.epoch, operation: "dispatch" }))
      .rejects.toMatchObject({ code: "gateway_fenced" });

    // The recoverable leader hint points at the current leader only.
    expect(await a1.currentLeaderHint()).toMatchObject({
      nodeId: "node-a2",
      epoch: newLeader.epoch,
      endpointHint: "http://192.0.2.10:43180",
    });
    // No automatic switch-back: the recovered node never wrote a higher epoch.
    expect(await sharedState.readHighWater(GROUP)).toBe(newLeader.epoch);
  });

  it("waits for the confirmation window before promoting the standby", async () => {
    const { clock, a1, a2 } = fixture();
    const oldLeader = await a1.acquire({ now: clock.now });

    clock.now = milliseconds(5_000);
    await expect(a2.takeOver({ afterWindowMs: 30_000, now: clock.now }))
      .rejects.toMatchObject({ code: "gateway_takeover_window_open" });

    clock.now = milliseconds(30_000);
    await expect(a2.takeOver({ afterWindowMs: 30_000, now: clock.now }))
      .resolves.toMatchObject({ role: "leader" });
    await expect(a1.guard.assertLeader({ groupId: GROUP, epoch: oldLeader.epoch, operation: "dispatch" }))
      .rejects.toMatchObject({ code: "gateway_fenced" });
  });

  it("restores credentials budgets and assignments before issuing a new epoch", async () => {
    const { clock, sharedState, a1, a2 } = fixture();
    const oldLeader = await a1.acquire({ now: clock.now });
    await sharedState.write({
      groupId: GROUP,
      key: "snapshot:credentials",
      value: { credentials: [{ name: "git", version: 4 }] },
      fencingEpoch: oldLeader.epoch,
      nodeId: "node-a1",
      now: clock.now,
    });
    await sharedState.write({
      groupId: GROUP,
      key: "snapshot:budgets",
      value: { budgets: [{ taskId: "task-1", limitMicroUsd: 500 }] },
      fencingEpoch: oldLeader.epoch,
      nodeId: "node-a1",
      now: clock.now,
    });
    await sharedState.write({
      groupId: GROUP,
      key: "snapshot:assignments",
      value: { assignments: [{ taskId: "task-1", slotId: "slot-1", path: "/data/project/HT1" }] },
      fencingEpoch: oldLeader.epoch,
      nodeId: "node-a1",
      now: clock.now,
    });

    clock.now = milliseconds(31_000);
    const newLeader = await a2.takeOver({ afterWindowMs: 30_000, now: clock.now });
    for (const key of ["snapshot:credentials", "snapshot:budgets", "snapshot:assignments"]) {
      await expect(sharedState.read({ groupId: GROUP, key, fencingEpoch: newLeader.epoch }))
        .resolves.not.toBeNull();
      await expect(sharedState.read({ groupId: GROUP, key, fencingEpoch: oldLeader.epoch }))
        .rejects.toMatchObject({ code: "gateway_fenced" });
    }
    expect(await sharedState.readHighWater(GROUP)).toBe(newLeader.epoch);
  });

  it("demotes the old leader when its renew loses the lease", async () => {
    const { clock, a1, a2 } = fixture();
    const oldLeader = await a1.acquire({ now: clock.now });
    clock.now = milliseconds(31_000);
    const newLeader = await a2.takeOver({ afterWindowMs: 30_000, now: clock.now });

    const renewed = await a1.renew({ now: clock.now });
    expect(renewed.role).toBe("standby");
    await expect(a1.guard.assertLeader({ groupId: GROUP, epoch: oldLeader.epoch, operation: "dispatch" }))
      .rejects.toMatchObject({ code: "gateway_fenced" });
    await expect(newLeader.guard.assertLeader({ groupId: GROUP, epoch: newLeader.epoch, operation: "budget-settle" }))
      .resolves.toBeUndefined();
  });

  it("fences a standby that tries to act at the leader's epoch", async () => {
    const { clock, a1, a2 } = fixture();
    const leader = await a1.acquire({ now: clock.now });
    const standby = await a2.acquire({ now: clock.now });
    expect(standby.role).toBe("standby");
    await expect(standby.guard.assertLeader({
      groupId: GROUP,
      epoch: leader.epoch,
      operation: "sign-session",
    })).rejects.toMatchObject({ code: "gateway_fenced" });
    await expect(standby.guard.assertLeader({
      groupId: GROUP,
      epoch: leader.epoch,
      operation: "not-a-real-operation" as never,
    })).rejects.toMatchObject({ code: "gateway_invalid_operation" });
  });

  it("exposes the critical operation vocabulary", () => {
    expect(CRITICAL_LEADER_OPERATIONS).toEqual([
      "dispatch",
      "sign-session",
      "credential-write",
      "budget-settle",
    ]);
    expect(isLeaderCriticalOperation("dispatch")).toBe(true);
    expect(isLeaderCriticalOperation("read-logs")).toBe(false);
  });
});
