import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { openGatewayDatabase, type GatewayDatabase } from "../persistence/sqlite";
import { createWorkerSupervisor } from "./supervisor";
import type { WorkerRuntimeBackend } from "./runtime/types";

const paths: string[] = [];
const databases: GatewayDatabase[] = [];

afterEach(async () => {
  for (const database of databases.splice(0)) database.close();
  await Promise.all(paths.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

async function fixture(input: {
  residentSlots?: number;
  elasticLimit?: number;
  image?: string;
  imageDigest?: string;
  imageVersionId?: string;
  withoutWorkerImage?: boolean;
} = {}) {
  const root = await mkdtemp(join(tmpdir(), "humanthread-worker-supervisor-"));
  paths.push(root);
  const database = await openGatewayDatabase({
    path: join(root, "gateway.db"),
    mode: "single",
    dataDir: root,
  });
  databases.push(database);
  const runtime: WorkerRuntimeBackend = {
    start: vi.fn(async ({ slotId }) => ({ runtimeId: `runtime-${slotId}` })),
    restart: vi.fn(async ({ slotId }) => ({ runtimeId: `runtime-${slotId}-restarted` })),
    destroy: vi.fn(async () => undefined),
  };
  const supervisor = createWorkerSupervisor({
    database,
    dataRoot: join(root, "data"),
    runtime,
    residentSlots: input.residentSlots ?? 3,
    elasticLimit: input.elasticLimit ?? 2,
    ...(input.withoutWorkerImage ? {} : {
      workerImage: {
        imageReference: input.image ?? `registry.internal/worker@sha256:${"a".repeat(64)}`,
        imageDigest: input.imageDigest ?? `sha256:${"a".repeat(64)}`,
        imageVersionId: input.imageVersionId ?? "1".repeat(32),
      },
    }),
  });
  return { database, runtime, supervisor, root };
}

function task(
  index: number,
  overrides: Partial<{
    taskId: string;
    haGroupId: string;
    projectSlug: string;
    taskShortId: string;
    capabilities: string[];
    checkpointRef: string | null;
  }> = {},
) {
  return {
    taskId: `task-${index}`,
    haGroupId: "a".repeat(32),
    projectSlug: "humanthread",
    taskShortId: `HT10000${index}`,
    capabilities: ["workspace.write", "command.execute"],
    checkpointRef: `checkpoints/attempt-${index}.json`,
    fencingEpoch: 1,
    ...overrides,
  };
}

describe("Worker slot supervisor", () => {
  it("refuses to start a Worker when no selectable image version is pinned", async () => {
    const { supervisor, runtime } = await fixture({ residentSlots: 1, elasticLimit: 0, withoutWorkerImage: true });
    const lease = await supervisor.prepareTask(task(1));
    await expect(supervisor.startTask({ taskId: lease.taskId, fencingEpoch: 1 })).rejects.toMatchObject({
      code: "worker_image_version_required",
    });
    expect(runtime.start).not.toHaveBeenCalled();
  });

  it("freezes the Worker image at start and never hot-swaps a running task", async () => {
    const firstVersion = "1".repeat(32);
    const secondVersion = "2".repeat(32);
    const firstImage = `registry.internal/worker@sha256:${"a".repeat(64)}`;
    const secondImage = `registry.internal/worker@sha256:${"b".repeat(64)}`;
    const { supervisor, runtime, database } = await fixture({
      residentSlots: 1,
      elasticLimit: 0,
      image: firstImage,
      imageDigest: `sha256:${"a".repeat(64)}`,
      imageVersionId: firstVersion,
    });
    const lease = await supervisor.prepareTask(task(1));
    await supervisor.startTask({
      taskId: "task-1",
      fencingEpoch: 1,
      gatewaySession: { endpoint: "http://127.0.0.1:43180", token: `htws_${"a".repeat(43)}` },
    });
    expect(runtime.start).toHaveBeenLastCalledWith(expect.objectContaining({
      slotId: lease.slotId,
      imageReference: firstImage,
      imageDigest: `sha256:${"a".repeat(64)}`,
      imageVersionId: firstVersion,
    }));
    expect(supervisor.getSlot(lease.slotId)).toMatchObject({
      imageReference: firstImage,
      imageDigest: `sha256:${"a".repeat(64)}`,
      imageVersionId: firstVersion,
    });

    database.setMeta("management.workerImage", JSON.stringify({
      imageReference: secondImage,
      imageDigest: `sha256:${"b".repeat(64)}`,
      imageVersionId: secondVersion,
    }));
    await supervisor.restartSlot({ slotId: lease.slotId, fencingEpoch: 1 });
    expect(runtime.restart).toHaveBeenLastCalledWith(expect.objectContaining({
      imageReference: firstImage,
      imageDigest: `sha256:${"a".repeat(64)}`,
      imageVersionId: firstVersion,
    }));
    expect(supervisor.getSlot(lease.slotId)?.imageVersionId).toBe(firstVersion);
  });

  it("uses the current Worker version for a new task without replacing a running task", async () => {
    const firstImage = `registry.internal/worker@sha256:${"a".repeat(64)}`;
    const secondImage = `registry.internal/worker@sha256:${"b".repeat(64)}`;
    let selected = {
      imageReference: firstImage,
      imageDigest: `sha256:${"a".repeat(64)}`,
      imageVersionId: "1".repeat(32),
    };
    const root = await mkdtemp(join(tmpdir(), "humanthread-worker-supervisor-version-switch-"));
    paths.push(root);
    const database = await openGatewayDatabase({
      path: join(root, "gateway.db"),
      mode: "single",
      dataDir: root,
    });
    databases.push(database);
    const runtime: WorkerRuntimeBackend = {
      start: vi.fn(async ({ slotId }) => ({ runtimeId: `runtime-${slotId}` })),
      restart: vi.fn(async ({ slotId }) => ({ runtimeId: `runtime-${slotId}-restarted` })),
      destroy: vi.fn(async () => undefined),
    };
    const supervisor = createWorkerSupervisor({
      database,
      dataRoot: join(root, "data"),
      runtime,
      residentSlots: 1,
      elasticLimit: 0,
      workerImage: () => selected,
    });

    const firstLease = await supervisor.prepareTask(task(1));
    await supervisor.startTask({ taskId: "task-1", fencingEpoch: 1 });
    expect(runtime.start).toHaveBeenLastCalledWith(expect.objectContaining({
      imageReference: firstImage,
      imageVersionId: "1".repeat(32),
    }));

    selected = {
      imageReference: secondImage,
      imageDigest: `sha256:${"b".repeat(64)}`,
      imageVersionId: "2".repeat(32),
    };
    await supervisor.restartSlot({ slotId: firstLease.slotId, fencingEpoch: 1 });
    expect(runtime.restart).toHaveBeenLastCalledWith(expect.objectContaining({
      imageReference: firstImage,
      imageVersionId: "1".repeat(32),
    }));

    await supervisor.releaseTask({ taskId: "task-1", fencingEpoch: 1, reason: "completed" });

    const secondLease = await supervisor.prepareTask(task(2));
    await supervisor.startTask({ taskId: "task-2", fencingEpoch: 1 });

    expect(secondLease.slotId).toBe(firstLease.slotId);
    expect(runtime.start).toHaveBeenLastCalledWith(expect.objectContaining({
      slotId: firstLease.slotId,
      imageReference: secondImage,
      imageDigest: `sha256:${"b".repeat(64)}`,
      imageVersionId: "2".repeat(32),
    }));
  });

  it("keeps one task in one slot and wakes elastic capacity when resident slots block", async () => {
    const { supervisor } = await fixture();
    const resident: Awaited<ReturnType<typeof supervisor.prepareTask>>[] = [];
    for (const index of [1, 2, 3]) resident.push(await supervisor.prepareTask(task(index)));

    for (const slot of resident) {
      await supervisor.markBlocked({ slotId: slot.slotId, reason: "rate_limited", fencingEpoch: 1 });
    }
    const elastic = await supervisor.prepareTask(task(4));

    expect(new Set(resident.map((slot) => slot.slotId))).toHaveLength(3);
    expect(elastic.slotId).not.toBe(resident[0]!.slotId);
    expect(elastic.capacityKind).toBe("elastic");
    expect(elastic.lifecycle).toBe("provisioning");
    expect(supervisor.activeTasksForSlot(resident[0]!.slotId)).toBe(1);
    expect(supervisor.activeTasksForSlot(elastic.slotId)).toBe(1);
  });

  it("reuses one logical slot for the same task and honours explicit sticky placement", async () => {
    const { supervisor } = await fixture();
    const first = await supervisor.prepareTask(task(1));
    const sameTask = await supervisor.prepareTask(task(1));
    const other = await supervisor.prepareTask(task(2));
    await supervisor.releaseTask({ taskId: "task-2", fencingEpoch: 1, reason: "completed" });
    const sticky = await supervisor.prepareTask(task(3, { taskId: "task-3" }), { stickySlotId: other.slotId });

    expect(sameTask.slotId).toBe(first.slotId);
    expect(sticky.slotId).toBe(other.slotId);
    await expect(supervisor.prepareTask(task(4), { stickySlotId: first.slotId })).rejects.toMatchObject({
      code: "worker_slot_occupied",
    });
  });

  it("restores the same task path, slot and checkpoint after a container restart", async () => {
    const { supervisor, runtime } = await fixture();
    const before = await supervisor.prepareTask(task(1));
    await supervisor.startTask({ taskId: "task-1", fencingEpoch: 1, checkpointRef: "checkpoints/attempt-1.json" });

    await supervisor.restartSlot({ slotId: before.slotId, fencingEpoch: 1 });
    const after = await supervisor.resumeTask({ taskId: "task-1", fencingEpoch: 1 });

    expect(after).toMatchObject({
      taskId: before.taskId,
      slotId: before.slotId,
      taskPath: before.taskPath,
      checkpointRef: before.checkpointRef,
      lifecycle: "running",
    });
    expect(runtime.restart).toHaveBeenCalledWith(expect.objectContaining({
      slotId: before.slotId,
      taskPath: before.taskPath,
    }));
  });

  it("rejects stale fencing epochs before changing slot ownership", async () => {
    const { supervisor } = await fixture();
    const lease = await supervisor.prepareTask(task(1));

    await expect(supervisor.releaseSlot({
      slotId: lease.slotId,
      fencingEpoch: 0,
      reason: "operator_release",
    })).rejects.toMatchObject({ code: "stale_fencing_epoch" });
    await supervisor.reserveSlot({ ...task(2), fencingEpoch: 2 });
    await expect(supervisor.restartSlot({ slotId: lease.slotId, fencingEpoch: 1 }))
      .rejects.toMatchObject({ code: "stale_fencing_epoch" });
  });

  it("serializes concurrent reservations without assigning one slot or task path twice", async () => {
    const { supervisor } = await fixture({ residentSlots: 1, elasticLimit: 2 });

    const results = await Promise.allSettled([
      supervisor.prepareTask(task(1)),
      supervisor.prepareTask(task(2)),
    ]);
    const fulfilled = results.filter((result): result is PromiseFulfilledResult<Awaited<ReturnType<typeof supervisor.prepareTask>>> => (
      result.status === "fulfilled"
    ));

    expect(fulfilled).toHaveLength(2);
    expect(new Set(fulfilled.map((result) => result.value.slotId))).toHaveLength(2);
    const duplicatePath = supervisor.prepareTask(task(3, {
      taskId: "task-other",
      taskShortId: "HT100001",
    }));
    await expect(duplicatePath).rejects.toMatchObject({ code: "worker_task_path_conflict" });
  });

  it("revokes per-slot credentials only after the runtime destroy succeeds", async () => {
    const destroyed: string[] = [];
    const { database, root } = await fixture({ residentSlots: 1, elasticLimit: 0 });
    const runtime: WorkerRuntimeBackend = {
      start: vi.fn(async ({ slotId }) => ({ runtimeId: `runtime-${slotId}` })),
      restart: vi.fn(async ({ slotId }) => ({ runtimeId: `runtime-${slotId}` })),
      destroy: vi.fn(async () => { throw new Error("destroy_failed"); }),
    };
    const failing = createWorkerSupervisor({
      database,
      dataRoot: join(root, "data"),
      runtime,
      residentSlots: 1,
      elasticLimit: 0,
      workerImage: {
        imageReference: `registry.internal/worker@sha256:${"a".repeat(64)}`,
        imageDigest: `sha256:${"a".repeat(64)}`,
        imageVersionId: "1".repeat(32),
      },
      onSlotDestroyed: (slotId) => destroyed.push(slotId),
    });
    const idle = await failing.prepareTask(task(11, { taskId: "task-idle-destroy" }));
    await failing.releaseSlot({ slotId: idle.slotId, fencingEpoch: 1, reason: "operator_release" });
    await expect(failing.destroySlot({ slotId: idle.slotId, fencingEpoch: 1 })).rejects.toThrow("destroy_failed");
    // 销毁失败时令牌必须继续有效，不能提前撤销。
    expect(destroyed).toEqual([]);
  });

  it("scales, restarts and destroys task slots through fenced operations", async () => {
    const { supervisor, runtime } = await fixture({ residentSlots: 1, elasticLimit: 2 });
    const first = await supervisor.prepareTask(task(1));
    await supervisor.releaseTask({ taskId: "task-1", fencingEpoch: 1, reason: "completed" });
    const idle = await supervisor.prepareTask(task(9, { taskId: "task-idle" }), { stickySlotId: first.slotId });
    await supervisor.startTask({
      taskId: idle.taskId,
      fencingEpoch: 1,
      gatewaySession: { endpoint: "http://127.0.0.1:43180", token: `htws_${"z".repeat(43)}` },
    });
    await supervisor.releaseSlot({ slotId: idle.slotId, fencingEpoch: 1, reason: "operator_release" });
    await supervisor.destroySlot({ slotId: idle.slotId, fencingEpoch: 1 });

    expect(runtime.start).toHaveBeenCalledWith(expect.objectContaining({ slotId: idle.slotId }));
    expect(runtime.destroy).toHaveBeenCalledWith(expect.objectContaining({ slotId: idle.slotId }));
    expect(supervisor.getSlot(idle.slotId)).toBeNull();

    const scaled = await supervisor.scaleSlots({
      haGroupId: "a".repeat(32),
      residentSlots: 3,
      elasticLimit: 3,
      fencingEpoch: 1,
    });
    expect(scaled).toHaveLength(3);
    expect(scaled[0]).toMatchObject({ capacityKind: "resident", lifecycle: "dormant" });

    const scaledResident = await Promise.all([3, 4, 5].map((index) => supervisor.prepareTask(task(index))));
    expect(new Set(scaledResident.map((lease) => lease.slotId)).size).toBe(3);

    const assigned = await supervisor.prepareTask(task(2));
    await supervisor.startTask({ taskId: "task-2", fencingEpoch: 1 });
    await supervisor.restartSlot({ slotId: assigned.slotId, fencingEpoch: 1 });
    expect(runtime.restart).toHaveBeenCalledWith(expect.objectContaining({ slotId: assigned.slotId }));
  });

  it("destroys the task Worker before the slot becomes available for another task", async () => {
    const { supervisor, runtime } = await fixture({ residentSlots: 1, elasticLimit: 0 });
    const lease = await supervisor.prepareTask(task(1));
    await supervisor.startTask({
      taskId: "task-1",
      fencingEpoch: 1,
      gatewaySession: {
        endpoint: "http://127.0.0.1:43180",
        token: `htws_${"g".repeat(43)}`,
      },
    });

    expect(runtime.start).toHaveBeenCalledWith(expect.objectContaining({
      slotId: lease.slotId,
      taskPath: expect.stringContaining("/humanthread/HT100001"),
      gatewaySession: {
        endpoint: "http://127.0.0.1:43180",
        token: `htws_${"g".repeat(43)}`,
      },
    }));

    await supervisor.releaseTask({ taskId: "task-1", fencingEpoch: 1, reason: "completed" });

    expect(runtime.destroy).toHaveBeenCalledWith({ slotId: lease.slotId, runtimeId: `runtime-${lease.slotId}` });
    expect(supervisor.getSlot(lease.slotId)).toMatchObject({
      lifecycle: "idle",
      currentTaskId: null,
      runtimeId: null,
    });
  });

  it("does not start a taskless Docker or Kubernetes Worker without a gateway session", async () => {
    const { supervisor, runtime } = await fixture({ residentSlots: 1, elasticLimit: 0 });
    const lease = await supervisor.prepareTask(task(1, { checkpointRef: null }));

    await expect(supervisor.startTask({ taskId: lease.taskId, fencingEpoch: 1 })).rejects.toMatchObject({
      code: "worker_session_required",
    });
    expect(runtime.start).not.toHaveBeenCalled();
    expect(supervisor.getSlot(lease.slotId)).toMatchObject({
      lifecycle: "provisioning",
      currentTaskId: lease.taskId,
      runtimeId: null,
    });
  });

  it("rejects capacity reconfiguration that could silently shrink active elastic capacity", async () => {
    const { supervisor } = await fixture({ residentSlots: 1, elasticLimit: 1 });

    await expect(supervisor.scaleSlots({
      haGroupId: "a".repeat(32),
      residentSlots: 2,
      elasticLimit: 0,
      fencingEpoch: 1,
    })).rejects.toMatchObject({ code: "invalid_capacity" });
  });

  it("blocks task slots during storage maintenance and resumes their prior lifecycle", async () => {
    const { supervisor } = await fixture();
    const running = await supervisor.prepareTask(task(1));
    await supervisor.startTask({ taskId: "task-1", fencingEpoch: 1 });
    const idle = await supervisor.prepareTask(task(2));
    await supervisor.releaseTask({ taskId: "task-2", fencingEpoch: 1, reason: "completed" });

    await supervisor.enterStorageMaintenance({ fencingEpoch: 1 });
    expect(supervisor.getSlot(running.slotId)).toMatchObject({
      lifecycle: "blocked",
      blockReason: "storage_maintenance",
    });
    expect(supervisor.getSlot(idle.slotId)).toMatchObject({
      lifecycle: "maintenance",
      blockReason: "storage_maintenance",
    });

    await supervisor.resumeAfterStorageRemount({ fencingEpoch: 1 });
    expect(supervisor.getSlot(running.slotId)).toMatchObject({ lifecycle: "running", blockReason: null });
    expect(supervisor.getSlot(idle.slotId)).toMatchObject({ lifecycle: "idle", blockReason: null });
  });

  it("persists logical slots and checkpoints when the gateway database is reopened", async () => {
    const root = await mkdtemp(join(tmpdir(), "humanthread-worker-supervisor-reopen-"));
    paths.push(root);
    const databasePath = join(root, "gateway.db");
    const firstDatabase = await openGatewayDatabase({ path: databasePath, mode: "single", dataDir: root });
    const runtime: WorkerRuntimeBackend = {
      start: vi.fn(async ({ slotId }) => ({ runtimeId: `runtime-${slotId}` })),
      restart: vi.fn(async ({ slotId }) => ({ runtimeId: `runtime-${slotId}-restarted` })),
      destroy: vi.fn(async () => undefined),
    };
    const first = createWorkerSupervisor({
      database: firstDatabase,
      dataRoot: join(root, "data"),
      runtime,
      residentSlots: 1,
      elasticLimit: 1,
      workerImage: {
        imageReference: `registry.internal/worker@sha256:${"a".repeat(64)}`,
        imageDigest: `sha256:${"a".repeat(64)}`,
        imageVersionId: "1".repeat(32),
      },
    });
    const before = await first.prepareTask(task(1));
    await first.startTask({ taskId: "task-1", fencingEpoch: 1, checkpointRef: "checkpoints/attempt-2.json" });
    firstDatabase.close();

    const secondDatabase = await openGatewayDatabase({ path: databasePath, mode: "single", dataDir: root });
    databases.push(secondDatabase);
    const second = createWorkerSupervisor({
      database: secondDatabase,
      dataRoot: join(root, "data"),
      runtime,
      residentSlots: 1,
      elasticLimit: 1,
      workerImage: {
        imageReference: `registry.internal/worker@sha256:${"a".repeat(64)}`,
        imageDigest: `sha256:${"a".repeat(64)}`,
        imageVersionId: "1".repeat(32),
      },
    });
    const resumed = await second.resumeTask({ taskId: "task-1", fencingEpoch: 1 });

    expect(resumed).toMatchObject({
      slotId: before.slotId,
      taskPath: before.taskPath,
      checkpointRef: "checkpoints/attempt-2.json",
      lifecycle: "running",
    });
  });

  it("updates task checkpoints without changing slot ownership", async () => {
    const { supervisor } = await fixture();
    const lease = await supervisor.prepareTask(task(1));
    await supervisor.startTask({ taskId: "task-1", fencingEpoch: 1 });

    await supervisor.checkpointTask({
      taskId: "task-1",
      slotId: lease.slotId,
      fencingEpoch: 1,
      checkpointRef: "checkpoints/attempt-2.json",
      checkpoint: { phase: "working", cursor: 2 },
    });
    const resumed = await supervisor.resumeTask({ taskId: "task-1", fencingEpoch: 1 });

    expect(resumed).toMatchObject({
      slotId: lease.slotId,
      taskPath: lease.taskPath,
      checkpointRef: "checkpoints/attempt-2.json",
      lifecycle: "running",
    });
  });

  it("rejects a checkpoint writer with a stale slot identity", async () => {
    const { supervisor } = await fixture();
    const lease = await supervisor.prepareTask(task(1));

    await expect(supervisor.checkpointTask({
      taskId: "task-1",
      slotId: "f".repeat(32),
      fencingEpoch: 1,
      checkpointRef: "checkpoints/attempt-2.json",
      checkpoint: {},
    })).rejects.toMatchObject({ code: "worker_slot_mismatch" });
  });

  it("issues Worker assignments without storage backend implementation details", async () => {
    const { supervisor } = await fixture();
    const lease = await supervisor.prepareTask(task(1));
    const assignment = await supervisor.assignmentForTask({
      taskId: "task-1",
      modelEntry: "http://127.0.0.1:4310/v1",
      fencingEpoch: 1,
    });

    expect(assignment).toEqual({
      version: 1,
      taskId: "task-1",
      slotId: lease.slotId,
      taskShortId: "HT100001",
      taskPath: "/data/humanthread/HT100001",
      modelEntry: "http://127.0.0.1:4310/v1",
      capabilities: ["command.execute", "workspace.write"],
      checkpointRef: "checkpoints/attempt-1.json",
    });
    expect(JSON.stringify(assignment)).not.toMatch(/pvc|ceph|s3|oss|containerId|podName/iu);
  });
});
