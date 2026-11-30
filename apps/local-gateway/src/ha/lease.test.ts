import { describe, expect, it } from "vitest";

import {
  DEFAULT_GATEWAY_LEASE_RENEW_MS,
  DEFAULT_GATEWAY_LEADER_CONFIRM_WINDOW_MS,
  DEFAULT_GATEWAY_LEASE_TTL_MS,
  RENEW_LEASE_LUA,
  createLeaseManager,
  createMemoryLeaseRedis,
  createUnavailableLeaseRedis,
} from "./lease";

const GROUP = "a".repeat(32);
const OTHER_GROUP = "b".repeat(32);
const START = new Date("2026-10-27T10:00:00.000Z");

function milliseconds(value: Date, offsetMs: number): Date {
  return new Date(value.getTime() + offsetMs);
}

describe("gateway Redis lease", () => {
  it("exposes the documented lease defaults", () => {
    expect(DEFAULT_GATEWAY_LEASE_TTL_MS).toBe(15_000);
    expect(DEFAULT_GATEWAY_LEASE_RENEW_MS).toBe(5_000);
    expect(DEFAULT_GATEWAY_LEADER_CONFIRM_WINDOW_MS).toBe(30_000);
    expect(RENEW_LEASE_LUA).toContain("pexpire");
  });

  it("acquires a lease with SET NX PX and renews it only for the owner", async () => {
    let now = START;
    const redis = createMemoryLeaseRedis({ now: () => now });
    const leases = createLeaseManager({ redis, now: () => now });

    const acquired = await leases.acquireLease({ groupId: GROUP, nodeId: "node-a1", now });
    expect(acquired.status).toBe("acquired");
    if (acquired.status !== "acquired") throw new Error("unreachable");
    expect(acquired.lease).toMatchObject({
      groupId: GROUP,
      nodeId: "node-a1",
      epoch: 1,
      ttlMs: DEFAULT_GATEWAY_LEASE_TTL_MS,
    });
    expect(acquired.lease.expiresAt).toBe(milliseconds(START, DEFAULT_GATEWAY_LEASE_TTL_MS).toISOString());

    const competing = await leases.acquireLease({ groupId: GROUP, nodeId: "node-a2", now });
    expect(competing.status).toBe("held");
    if (competing.status !== "held") throw new Error("unreachable");
    expect(competing.holder).toContain("node-a1");

    now = milliseconds(START, DEFAULT_GATEWAY_LEASE_RENEW_MS);
    const renewed = await leases.renewLease({ lease: acquired.lease, now });
    expect(renewed.status).toBe("renewed");
    if (renewed.status !== "renewed") throw new Error("unreachable");
    expect(renewed.lease.expiresAt)
      .toBe(milliseconds(now, DEFAULT_GATEWAY_LEASE_TTL_MS).toISOString());

    // Another writer that does not own the token cannot renew the lease.
    const stolen = await leases.renewLease({
      lease: { ...acquired.lease, token: "node-a2:forged" },
      now,
    });
    expect(stolen.status).toBe("lost");
  });

  it("assigns a strictly increasing epoch when an expired lease is re-acquired", async () => {
    let now = START;
    const redis = createMemoryLeaseRedis({ now: () => now });
    const leases = createLeaseManager({ redis, now: () => now });

    const first = await leases.acquireLease({ groupId: GROUP, nodeId: "node-a1", now });
    if (first.status !== "acquired") throw new Error("first acquire failed");

    // The old leader missed its renewals: its lease expires and another node wins it.
    now = milliseconds(START, DEFAULT_GATEWAY_LEASE_TTL_MS + 1);
    const second = await leases.acquireLease({ groupId: GROUP, nodeId: "node-a2", now });
    expect(second.status).toBe("acquired");
    if (second.status !== "acquired") throw new Error("second acquire failed");
    expect(second.lease.epoch).toBeGreaterThan(first.lease.epoch);

    // The old lease is expired, so renewing it fails closed.
    expect((await leases.renewLease({ lease: first.lease, now })).status).toBe("lost");

    // Another group keeps an independent lease and epoch sequence.
    const otherGroup = await leases.acquireLease({ groupId: OTHER_GROUP, nodeId: "node-b1", now });
    expect(otherGroup.status).toBe("acquired");
    if (otherGroup.status !== "acquired") throw new Error("other group acquire failed");
    expect(otherGroup.lease.epoch).toBe(1);
  });

  it("releases a lease so a standby can acquire it without waiting for the TTL", async () => {
    let now = START;
    const redis = createMemoryLeaseRedis({ now: () => now });
    const leases = createLeaseManager({ redis, now: () => now });
    const first = await leases.acquireLease({ groupId: GROUP, nodeId: "node-a1", now });
    if (first.status !== "acquired") throw new Error("first acquire failed");

    expect(await leases.releaseLease({ lease: first.lease })).toEqual({ released: true });
    expect(await leases.releaseLease({ lease: first.lease })).toEqual({ released: false });

    const second = await leases.acquireLease({ groupId: GROUP, nodeId: "node-a2", now });
    expect(second.status).toBe("acquired");
    if (second.status !== "acquired") throw new Error("second acquire failed");
    expect(second.lease.epoch).toBeGreaterThan(first.lease.epoch);
  });

  it("reports lease_unavailable without electing a leader while Redis is unavailable", async () => {
    const now = START;
    const unavailable = createUnavailableLeaseRedis();
    const leases = createLeaseManager({ redis: unavailable, now: () => now });

    await expect(leases.acquireLease({ groupId: GROUP, nodeId: "node-a1", now }))
      .resolves.toMatchObject({ status: "lease_unavailable" });
    await expect(leases.renewLease({
      lease: {
        groupId: GROUP,
        nodeId: "node-a1",
        epoch: 1,
        ttlMs: DEFAULT_GATEWAY_LEASE_TTL_MS,
        token: "node-a1:token",
        acquiredAt: now.toISOString(),
        expiresAt: milliseconds(now, DEFAULT_GATEWAY_LEASE_TTL_MS).toISOString(),
      },
      now,
    })).resolves.toMatchObject({ status: "lease_unavailable" });
    expect(await leases.releaseLease({
      lease: {
        groupId: GROUP,
        nodeId: "node-a1",
        epoch: 1,
        ttlMs: DEFAULT_GATEWAY_LEASE_TTL_MS,
        token: "node-a1:token",
        acquiredAt: now.toISOString(),
        expiresAt: milliseconds(now, DEFAULT_GATEWAY_LEASE_TTL_MS).toISOString(),
      },
    })).toEqual({ released: false });
  });

  it("validates group, node and TTL inputs", async () => {
    const redis = createMemoryLeaseRedis({ now: () => START });
    const leases = createLeaseManager({ redis, now: () => START });
    await expect(leases.acquireLease({ groupId: "", nodeId: "node-a1", now: START }))
      .rejects.toMatchObject({ code: "gateway_state_invalid" });
    await expect(leases.acquireLease({ groupId: GROUP, nodeId: "", now: START }))
      .rejects.toMatchObject({ code: "gateway_state_invalid" });
    await expect(leases.acquireLease({ groupId: GROUP, nodeId: "node-a1", now: START, ttlMs: 0 }))
      .rejects.toMatchObject({ code: "gateway_state_invalid" });
  });
});
