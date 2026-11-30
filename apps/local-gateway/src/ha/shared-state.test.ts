import { describe, expect, it } from "vitest";

import {
  GATEWAY_HA_LEADERSHIP_KEY,
  createMemorySharedGatewayState,
  gatewayHaError,
  isGatewayHaError,
} from "./shared-state";

const GROUP = "a".repeat(32);
const OTHER_GROUP = "b".repeat(32);
const NOW = new Date("2026-10-27T10:00:00.000Z");
const LATER = new Date("2026-10-27T10:05:00.000Z");

describe("shared gateway state", () => {
  it("allows only the current leader epoch to write shared state", async () => {
    const state = createMemorySharedGatewayState();

    const first = await state.write({
      groupId: GROUP,
      key: "assignment:task-1",
      value: { taskId: "task-1", slotId: "slot-1" },
      fencingEpoch: 2,
      nodeId: "node-a1",
      now: NOW,
    });
    expect(first).toMatchObject({ fencingEpoch: 2, version: 1, updatedBy: "node-a1" });
    expect(first.updatedAt).toBe(NOW.toISOString());

    // The old leader is fenced even for a brand-new key of the same group.
    await expect(state.write({
      groupId: GROUP,
      key: "assignment:task-2",
      value: { taskId: "task-2" },
      fencingEpoch: 1,
      nodeId: "node-a2",
      now: LATER,
    })).rejects.toMatchObject({ code: "gateway_fenced" });

    // Two writers claiming the same epoch is a dual-leader negative.
    await expect(state.write({
      groupId: GROUP,
      key: "assignment:task-1",
      value: { taskId: "task-1", slotId: "slot-2" },
      fencingEpoch: 2,
      nodeId: "node-a2",
      now: LATER,
    })).rejects.toMatchObject({ code: "gateway_fenced" });

    // The current leader keeps writing at its epoch and versions advance.
    const second = await state.write({
      groupId: GROUP,
      key: "assignment:task-1",
      value: { taskId: "task-1", slotId: "slot-2" },
      fencingEpoch: 2,
      nodeId: "node-a1",
      now: LATER,
    });
    expect(second).toMatchObject({ fencingEpoch: 2, version: 2, updatedBy: "node-a1" });
    expect(second.value).toEqual({ taskId: "task-1", slotId: "slot-2" });

    // A stale epoch cannot read authoritative state either.
    await expect(state.read({ groupId: GROUP, key: "assignment:task-1", fencingEpoch: 1 }))
      .rejects.toMatchObject({ code: "gateway_fenced" });
    await expect(state.read({ groupId: GROUP, key: "assignment:task-1", fencingEpoch: 2 }))
      .resolves.toMatchObject({ value: { slotId: "slot-2" } });
  });

  it("keeps the fencing high-water mark monotonic per group", async () => {
    const state = createMemorySharedGatewayState();
    await state.write({
      groupId: GROUP,
      key: "assignments:task-1",
      value: { taskId: "task-1", slotId: "slot-1" },
      fencingEpoch: 1,
      nodeId: "node-a1",
      now: NOW,
    });
    const takeover = await state.write({
      groupId: GROUP,
      key: GATEWAY_HA_LEADERSHIP_KEY,
      value: { nodeId: "node-a2", epoch: 4 },
      fencingEpoch: 4,
      nodeId: "node-a2",
      now: LATER,
    });
    expect(takeover.version).toBe(1);
    expect(await state.readHighWater(GROUP)).toBe(4);
    expect(await state.listKeys(GROUP)).toEqual(["assignments:task-1", GATEWAY_HA_LEADERSHIP_KEY]);

    // Another group is independent: its epoch sequence starts from zero.
    expect(await state.readHighWater(OTHER_GROUP)).toBe(0);
    await expect(state.read({ groupId: OTHER_GROUP, key: "leadership", fencingEpoch: 1 }))
      .resolves.toBeNull();
  });

  it("returns null for unknown keys and keeps values JSON round-trippable", async () => {
    const state = createMemorySharedGatewayState();
    await expect(state.read({ groupId: GROUP, key: "missing", fencingEpoch: 1 })).resolves.toBeNull();
    const value = {
      credentials: [{ name: "git", version: 3, purpose: "git" }],
      budgets: { limitMicroUsd: 1_000_000, consumedMicroUsd: 12 },
      assignments: [{ taskId: "task-1", slotId: "slot-1", path: "/data/project/HT1" }],
    };
    await state.write({
      groupId: GROUP,
      key: "snapshot",
      value,
      fencingEpoch: 7,
      nodeId: "node-a1",
      now: NOW,
    });
    const record = await state.read({ groupId: GROUP, key: "snapshot", fencingEpoch: 7 });
    expect(record?.value).toEqual(value);
    // Callers must not be able to mutate stored state through the returned object.
    (record!.value as { budgets: { limitMicroUsd: number } }).budgets.limitMicroUsd = 0;
    const reread = await state.read({ groupId: GROUP, key: "snapshot", fencingEpoch: 7 });
    expect((reread!.value as typeof value).budgets.limitMicroUsd).toBe(1_000_000);
  });

  it("rejects invalid fencing epochs and group identifiers", async () => {
    const state = createMemorySharedGatewayState();
    for (const fencingEpoch of [0, -1, 1.5, Number.NaN]) {
      await expect(state.write({
        groupId: GROUP,
        key: "key",
        value: {},
        fencingEpoch,
        nodeId: "node-a1",
        now: NOW,
      })).rejects.toMatchObject({ code: "gateway_state_invalid" });
      await expect(state.read({ groupId: GROUP, key: "key", fencingEpoch }))
        .rejects.toMatchObject({ code: "gateway_state_invalid" });
    }
    await expect(state.readHighWater("")).rejects.toMatchObject({ code: "gateway_state_invalid" });
    await expect(state.read({ groupId: "bad group id", key: "key", fencingEpoch: 1 }))
      .rejects.toMatchObject({ code: "gateway_state_invalid" });
  });

  it("exposes protective error helpers", () => {
    const error = gatewayHaError("gateway_fenced", "旧主已被超出");
    expect(error).toBeInstanceOf(Error);
    expect(error.code).toBe("gateway_fenced");
    expect(isGatewayHaError(error)).toBe(true);
    expect(isGatewayHaError(new Error("plain"))).toBe(false);
    expect(isGatewayHaError({ code: "gateway_fenced" })).toBe(false);
  });
});
