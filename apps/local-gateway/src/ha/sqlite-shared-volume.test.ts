import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { createSqliteSharedVolumeState } from "./sqlite-shared-volume";

const GROUP = "a".repeat(32);
const NOW = new Date("2026-10-27T10:00:00.000Z");
const LATER = new Date("2026-10-27T10:05:00.000Z");
const paths: string[] = [];

async function sharedVolumePath(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "humanthread-gateway-ha-"));
  paths.push(root);
  return join(root, "shared-volume", "gateway-ha.db");
}

afterEach(async () => {
  await Promise.all(paths.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

describe("SQLite shared-volume gateway state", () => {
  it("shares authoritative state between two nodes backed by the same volume", async () => {
    const path = await sharedVolumePath();
    const leader = createSqliteSharedVolumeState({ path });
    const standby = createSqliteSharedVolumeState({ path });
    try {
      await leader.write({
        groupId: GROUP,
        key: "credentials:project-1",
        value: { credentials: [{ name: "git", version: 2 }] },
        fencingEpoch: 1,
        nodeId: "node-a1",
        now: NOW,
      });
      const observed = await standby.read({ groupId: GROUP, key: "credentials:project-1", fencingEpoch: 1 });
      expect(observed?.value).toEqual({ credentials: [{ name: "git", version: 2 }] });
      expect(await standby.readHighWater(GROUP)).toBe(1);

      // The standby loses the election and stays fenced on the shared volume.
      await expect(standby.write({
        groupId: GROUP,
        key: "credentials:project-1",
        value: { credentials: [] },
        fencingEpoch: 1,
        nodeId: "node-a2",
        now: LATER,
      })).rejects.toMatchObject({ code: "gateway_fenced" });
    } finally {
      leader.close();
      standby.close();
    }
  });

  it("persists fencing epochs and records across process restarts", async () => {
    const path = await sharedVolumePath();
    const first = createSqliteSharedVolumeState({ path });
    await first.write({
      groupId: GROUP,
      key: "budgets:task-1",
      value: { limitMicroUsd: 100, consumedMicroUsd: 40 },
      fencingEpoch: 3,
      nodeId: "node-a1",
      now: NOW,
    });
    first.close();

    const reopened = createSqliteSharedVolumeState({ path });
    try {
      expect(await reopened.readHighWater(GROUP)).toBe(3);
      const record = await reopened.read({ groupId: GROUP, key: "budgets:task-1", fencingEpoch: 3 });
      expect(record).toMatchObject({ fencingEpoch: 3, version: 1 });
      // 标识列按仓库规则保存 MD5 摘要，不回写原始节点标识。
      expect(record?.updatedBy).toMatch(/^[a-f0-9]{32}$/u);
      expect(record?.updatedBy).not.toBe("node-a1");
      expect(record?.value).toEqual({ limitMicroUsd: 100, consumedMicroUsd: 40 });

      // A recovering old leader still holds only epoch 2 and stays fenced.
      await expect(reopened.read({ groupId: GROUP, key: "budgets:task-1", fencingEpoch: 2 }))
        .rejects.toMatchObject({ code: "gateway_fenced" });
      await expect(reopened.write({
        groupId: GROUP,
        key: "assignments:task-1",
        value: { slotId: "slot-1" },
        fencingEpoch: 2,
        nodeId: "node-a1",
        now: LATER,
      })).rejects.toMatchObject({ code: "gateway_fenced" });
    } finally {
      reopened.close();
    }
  });

  it("fences a dual leader that claims the same epoch on the shared volume", async () => {
    const path = await sharedVolumePath();
    const a1 = createSqliteSharedVolumeState({ path });
    const a2 = createSqliteSharedVolumeState({ path });
    try {
      await a1.write({
        groupId: GROUP,
        key: "leadership",
        value: { nodeId: "node-a1", epoch: 2 },
        fencingEpoch: 2,
        nodeId: "node-a1",
        now: NOW,
      });
      await expect(a2.write({
        groupId: GROUP,
        key: "leadership",
        value: { nodeId: "node-a2", epoch: 2 },
        fencingEpoch: 2,
        nodeId: "node-a2",
        now: LATER,
      })).rejects.toMatchObject({ code: "gateway_fenced" });
      expect(await a2.readHighWater(GROUP)).toBe(2);
    } finally {
      a1.close();
      a2.close();
    }
  });

  it("creates its schema idempotently and rejects invalid input", async () => {
    const path = await sharedVolumePath();
    const state = createSqliteSharedVolumeState({ path });
    try {
      await expect(state.read({ groupId: "", key: "key", fencingEpoch: 1 }))
        .rejects.toMatchObject({ code: "gateway_state_invalid" });
      await expect(state.write({
        groupId: GROUP,
        key: "key",
        value: {},
        fencingEpoch: 0,
        nodeId: "node-a1",
        now: NOW,
      })).rejects.toMatchObject({ code: "gateway_state_invalid" });
      await expect(state.read({ groupId: GROUP, key: "missing", fencingEpoch: 1 })).resolves.toBeNull();
    } finally {
      state.close();
    }
    const again = createSqliteSharedVolumeState({ path });
    try {
      expect(await again.listKeys(GROUP)).toEqual([]);
    } finally {
      again.close();
    }
  });

  it("stores identifier columns as fixed-width MD5 digests", async () => {
    const path = await sharedVolumePath();
    const state = createSqliteSharedVolumeState({ path });
    try {
      await state.write({
        groupId: GROUP,
        key: "assignments:task-1",
        value: { slotId: "slot-1" },
        fencingEpoch: 1,
        nodeId: "node-a1",
        now: NOW,
      });
    } finally {
      state.close();
    }
    const { DatabaseSync } = await import("node:sqlite");
    const database = new DatabaseSync(path);
    try {
      const row = database.prepare(`
        SELECT group_digest, updated_by_digest FROM gateway_ha_shared_state
      `).get() as { group_digest: string; updated_by_digest: string };
      expect(row.group_digest).toMatch(/^[a-f0-9]{32}$/u);
      expect(row.updated_by_digest).toMatch(/^[a-f0-9]{32}$/u);
      expect(row.group_digest).not.toBe(GROUP);
    } finally {
      database.close();
    }
  });
});
