import { mkdir } from "node:fs/promises";

import type { GatewayDatabase } from "../persistence/sqlite";
import type { GatewayWorkerSession, WorkerRuntimeBackend } from "./runtime/types";
import {
  isWorkerLifecycle,
  normalizeCapabilities,
  workerSlotId,
  type PrepareTaskInput,
  type SlotLease,
  type WorkerBlockReason,
  type WorkerLifecycle,
  type WorkerSlot,
  type WorkerTaskSlot,
} from "./slot-state";
import { resolveTaskPath } from "./workspace";

const gatewayCapabilityPattern = /^[a-z][a-z0-9]*(?:[._-][a-z0-9]+)+$/u;

export type GatewayAssignment = {
  version: 1;
  taskId: string;
  slotId: string;
  taskShortId: string;
  taskPath: string;
  modelEntry: string;
  capabilities: string[];
  checkpointRef?: string | null;
};

export interface WorkerSupervisor {
  reserveSlot(input: Pick<PrepareTaskInput, "haGroupId" | "capabilities" | "fencingEpoch"> & {
    taskId?: string;
    stickySlotId?: string;
    projectSlug?: string;
    taskShortId?: string;
  }): Promise<SlotLease>;
  prepareTask(input: PrepareTaskInput, options?: { stickySlotId?: string }): Promise<SlotLease>;
  scaleSlots(input: { haGroupId: string; residentSlots: number; elasticLimit: number; fencingEpoch: number }): Promise<WorkerSlot[]>;
  startTask(input: {
    taskId: string;
    fencingEpoch: number;
    checkpointRef?: string | null;
    gatewaySession?: GatewayWorkerSession;
  }): Promise<SlotLease>;
  resumeTask(input: { taskId: string; fencingEpoch: number }): Promise<SlotLease>;
  checkpointTask(input: {
    taskId: string;
    slotId: string;
    fencingEpoch: number;
    checkpointRef: string;
    checkpoint: unknown;
  }): Promise<SlotLease>;
  markBlocked(input: { slotId: string; reason: WorkerBlockReason; fencingEpoch: number }): Promise<SlotLease>;
  restartSlot(input: { slotId: string; fencingEpoch: number }): Promise<SlotLease>;
  releaseTask(input: { taskId: string; fencingEpoch: number; reason: string }): Promise<void>;
  releaseSlot(input: { slotId: string; fencingEpoch: number; reason: string }): Promise<void>;
  destroySlot(input: { slotId: string; fencingEpoch: number }): Promise<void>;
  enterStorageMaintenance(input: { fencingEpoch: number }): Promise<void>;
  resumeAfterStorageRemount(input: { fencingEpoch: number }): Promise<void>;
  assignmentForTask(input: { taskId: string; modelEntry: string; fencingEpoch: number }): Promise<GatewayAssignment>;
  getSlot(slotId: string): WorkerSlot | null;
  activeTasksForSlot(slotId: string): number;
}

export interface FrozenWorkerImage {
  imageReference: string;
  imageDigest: string;
  imageVersionId: string;
}

export function createWorkerSupervisor(input: {
  database: GatewayDatabase;
  dataRoot: string;
  runtime: WorkerRuntimeBackend;
  residentSlots: number;
  elasticLimit: number;
  workerImage?: FrozenWorkerImage | (() => FrozenWorkerImage | null);
  /** 实跑镜像 digest 与冻结引用漂移时，该槽位不再接新任务（版本核对模块注入）。 */
  imageDriftBlocked?: (slotId: string) => boolean;
  onTaskReleased?: (input: { taskId: string; reason: string }) => void;
  /**
   * 槽位真正销毁后的回调。用于撤销只属于该槽位的长期凭据（例如引导令牌），
   * 不能放在 destroy 之前：销毁失败时令牌应当继续有效。
   */
  onSlotDestroyed?: (slotId: string) => void;
  now?: () => Date;
}): WorkerSupervisor {
  if (!Number.isInteger(input.residentSlots) || input.residentSlots < 1 || input.residentSlots > 1_024) {
    throw supervisorError("invalid_capacity", "Worker resident slot count is invalid");
  }
  if (!Number.isInteger(input.elasticLimit) || input.elasticLimit < 0 || input.elasticLimit > 1_024) {
    throw supervisorError("invalid_capacity", "Worker elastic slot limit is invalid");
  }
  const now = input.now ?? (() => new Date());
  const isDriftBlocked = (slotId: string): boolean => input.imageDriftBlocked?.(slotId) === true;
  const assertNoImageDrift = (slotId: string): void => {
    if (isDriftBlocked(slotId)) {
      throw supervisorError("worker_image_drift_blocked", "Worker slot is blocked by runtime image drift");
    }
  };
  let accessQueue = Promise.resolve();
  const serialized = async <T>(operation: () => Promise<T>): Promise<T> => {
    const previous = accessQueue;
    let release!: () => void;
    accessQueue = new Promise<void>((resolve) => { release = resolve; });
    await previous;
    try {
      return await operation();
    } finally {
      release();
    }
  };

  const getSlot = (slotId: string): WorkerSlot | null => {
    const row = input.database.queryOne("SELECT * FROM gateway_worker_slots WHERE slot_id = ?", slotId);
    return row ? slotFromRow(row) : null;
  };
  const getTask = (taskId: string): WorkerTaskSlot | null => {
    const row = input.database.queryOne("SELECT * FROM gateway_worker_tasks WHERE task_id = ?", taskId);
    return row ? taskFromRow(row) : null;
  };
  const capacityFor = (haGroupId: string): { residentSlots: number; elasticLimit: number } => {
    const row = input.database.queryOne(
      "SELECT resident_slots, elastic_limit FROM gateway_worker_capacity WHERE ha_group_id = ?",
      haGroupId,
    );
    return row
      ? { residentSlots: Number(row.resident_slots), elasticLimit: Number(row.elastic_limit) }
      : { residentSlots: input.residentSlots, elasticLimit: input.elasticLimit };
  };
  const assertFencing = (fencingEpoch: number): void => {
    if (!Number.isInteger(fencingEpoch) || fencingEpoch < 0) {
      throw supervisorError("invalid_fencing_epoch", "Worker fencing epoch is invalid");
    }
    const rows = input.database.queryAll("SELECT fencing_epoch FROM gateway_worker_tasks ORDER BY fencing_epoch DESC LIMIT 1");
    const current = Number(rows[0]?.fencing_epoch ?? 0);
    if (fencingEpoch === 0 || fencingEpoch < current) throw supervisorError("stale_fencing_epoch", "Worker fencing epoch is stale");
  };
  const updateSlot = (slot: WorkerSlot, patch: Partial<WorkerSlot>): WorkerSlot => {
    const next = { ...slot, ...patch, updatedAt: now().toISOString() };
    input.database.execute(`
      UPDATE gateway_worker_slots SET
        lifecycle = ?, previous_lifecycle = ?, health = ?, block_reason = ?,
        current_task_id = ?, runtime_id = ?, image_reference = ?, image_digest = ?,
        image_version_id = ?, updated_at = ?
      WHERE slot_id = ?
    `, next.lifecycle, next.previousLifecycle, next.health, next.blockReason,
    next.currentTaskId, next.runtimeId, next.imageReference, next.imageDigest,
    next.imageVersionId, next.updatedAt, next.slotId);
    return next;
  };
  const leaseFor = (task: WorkerTaskSlot, slot: WorkerSlot): SlotLease => ({
    taskId: task.taskId,
    slotId: slot.slotId,
    haGroupId: task.haGroupId,
    capacityKind: slot.capacityKind,
    lifecycle: slot.lifecycle,
    health: slot.health,
    taskPath: resolveTaskPath({ projectSlug: task.projectSlug, taskShortId: task.taskShortId }, "/data"),
    checkpointRef: task.checkpointRef,
    fencingEpoch: task.fencingEpoch,
  });
  const ensureSlot = (haGroupId: string, capacityKind: "resident" | "elastic", ordinal: number): WorkerSlot => {
    const slotId = workerSlotId({ haGroupId, capacityKind, ordinal });
    const existing = getSlot(slotId);
    if (existing) return existing;
    const createdAt = now().toISOString();
    input.database.execute(`
      INSERT INTO gateway_worker_slots (
        slot_id, ha_group_id, capacity_kind, lifecycle, previous_lifecycle,
        health, block_reason, capabilities_json, current_task_id, runtime_id, updated_at
      ) VALUES (?, ?, ?, 'dormant', NULL, 'offline', NULL, '[]', NULL, NULL, ?)
    `, slotId, haGroupId, capacityKind, createdAt);
    return getSlot(slotId)!;
  };
  const slotsForGroup = (haGroupId: string): WorkerSlot[] => input.database.queryAll(`
    SELECT * FROM gateway_worker_slots WHERE ha_group_id = ? ORDER BY capacity_kind, slot_id
  `, haGroupId).map(slotFromRow);
  const findAvailableSlot = (task: PrepareTaskInput, stickySlotId?: string): {
    slot: WorkerSlot;
  } => {
    const capabilities = normalizeCapabilities(task.capabilities);
    const slots = slotsForGroup(task.haGroupId);
    if (stickySlotId) {
      const slot = slots.find((candidate) => candidate.slotId === stickySlotId);
      if (!slot) throw supervisorError("worker_slot_not_found", "Sticky Worker slot was not found");
      assertNoImageDrift(slot.slotId);
      if (slot.currentTaskId !== null) throw supervisorError("worker_slot_occupied", "Sticky Worker slot is occupied");
      if (!compatible(slot, capabilities)) throw supervisorError("worker_slot_incompatible", "Sticky Worker slot is incompatible");
      return { slot };
    }
    for (const slot of slots.filter((candidate) => candidate.capacityKind === "resident")) {
      if (slot.capacityKind === "resident" && slot.currentTaskId === null
        && !isDriftBlocked(slot.slotId) && compatible(slot, capabilities)) {
        return { slot };
      }
    }
    for (const slot of slots.filter((candidate) => candidate.capacityKind === "elastic")) {
      if (slot.capacityKind === "elastic" && slot.currentTaskId === null && compatible(slot, capabilities)
        && !isDriftBlocked(slot.slotId)
        && slot.lifecycle !== "terminating" && slot.lifecycle !== "quarantined") {
        return { slot };
      }
    }
    const capacity = capacityFor(task.haGroupId);
    const existingResident = slots.filter((slot) => slot.capacityKind === "resident").length;
    if (existingResident < capacity.residentSlots) {
      return { slot: ensureSlot(task.haGroupId, "resident", existingResident) };
    }
    const existingElastic = slots.filter((slot) => slot.capacityKind === "elastic").length;
    if (existingElastic >= capacity.elasticLimit) throw supervisorError("worker_capacity_exhausted", "Worker slot capacity is exhausted");
    return { slot: ensureSlot(task.haGroupId, "elastic", existingElastic) };
  };

  const prepareTask = async (task: PrepareTaskInput, options: { stickySlotId?: string } = {}) => {
    return serialized(() => prepareTaskInTransaction(task, options));
  };
  const prepareTaskInTransaction = async (task: PrepareTaskInput, options: { stickySlotId?: string } = {}) => {
    assertFencing(task.fencingEpoch);
    const existing = getTask(task.taskId);
    if (existing) {
      const slot = getSlot(existing.slotId);
      if (!slot || slot.currentTaskId !== task.taskId) throw supervisorError("worker_slot_inconsistent", "Worker task slot is inconsistent");
      return leaseFor(existing, slot);
    }
    const { slot } = findAvailableSlot(task, options.stickySlotId);
    if (slot.currentTaskId !== null) throw supervisorError("worker_slot_occupied", "Worker slot already owns another task");
    const taskPath = resolveTaskPath(task, input.dataRoot);
    const duplicatePath = input.database.queryOne(
      "SELECT task_id FROM gateway_worker_tasks WHERE task_path = ?",
      taskPath,
    );
    if (duplicatePath) throw supervisorError("worker_task_path_conflict", "Worker task path already belongs to another task");
    await mkdir(taskPath, { recursive: true, mode: 0o700 });
    const timestamp = now().toISOString();
    const capabilities = normalizeCapabilities(task.capabilities);
    input.database.transaction(() => {
      input.database.execute(`
        INSERT INTO gateway_worker_tasks (
          task_id, slot_id, ha_group_id, project_slug, task_short_id, task_path,
          capabilities_json, checkpoint_ref, checkpoint_json, fencing_epoch, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `, task.taskId, slot.slotId, task.haGroupId, task.projectSlug, task.taskShortId,
      taskPath.replace(/\/$/u, ""), JSON.stringify(capabilities), task.checkpointRef ?? null,
      task.checkpoint === undefined ? null : JSON.stringify(task.checkpoint), task.fencingEpoch, timestamp, timestamp);
      input.database.execute(`
        UPDATE gateway_worker_slots SET
          capabilities_json = ?, lifecycle = 'provisioning', previous_lifecycle = NULL,
          health = 'degraded', block_reason = NULL, current_task_id = ?, updated_at = ?
        WHERE slot_id = ?
      `, JSON.stringify(capabilities), task.taskId, timestamp, slot.slotId);
    });
    const persisted = getTask(task.taskId)!;
    const assignedSlot = getSlot(slot.slotId)!;
    const lease = leaseFor(persisted, assignedSlot);
    return lease;
  };

  return {
    async reserveSlot(input) {
      if (input.taskId && input.projectSlug && input.taskShortId) {
        return prepareTask({
          ...input,
          taskId: input.taskId,
          projectSlug: input.projectSlug,
          taskShortId: input.taskShortId,
        }, { ...(input.stickySlotId === undefined ? {} : { stickySlotId: input.stickySlotId }) });
      }
      assertFencing(input.fencingEpoch);
      return serialized(async () => {
        const available = slotsForGroup(input.haGroupId).find((slot) => (
          slot.capacityKind === "resident" && slot.currentTaskId === null
          && !isDriftBlocked(slot.slotId)
          && compatible(slot, normalizeCapabilities(input.capabilities))
        ));
        return leaseForEmptySlot(available ?? findAvailableSlot({
          taskId: "",
          haGroupId: input.haGroupId,
          projectSlug: "unassigned",
          taskShortId: "HT100000",
          capabilities: input.capabilities,
          fencingEpoch: input.fencingEpoch,
        }, input.stickySlotId).slot, input.fencingEpoch);
      });
    },
    prepareTask,
    async scaleSlots({ haGroupId, residentSlots, elasticLimit, fencingEpoch }) {
      assertFencing(fencingEpoch);
      if (!Number.isInteger(residentSlots) || residentSlots < 1 || !Number.isInteger(elasticLimit) || elasticLimit < 0) {
        throw supervisorError("invalid_capacity", "Worker capacity is invalid");
      }
      if (residentSlots > input.residentSlots && elasticLimit < input.elasticLimit) {
        throw supervisorError("invalid_capacity", "Worker capacity reconfiguration would shrink elastic capacity");
      }
      return serialized(async () => {
        const current = capacityFor(haGroupId);
        if (residentSlots > current.residentSlots && elasticLimit < current.elasticLimit) {
          throw supervisorError("invalid_capacity", "Worker capacity reconfiguration would shrink elastic capacity");
        }
        const activeElastic = slotsForGroup(haGroupId)
          .filter((slot) => slot.capacityKind === "elastic")
          .length;
        if (elasticLimit < activeElastic) {
          throw supervisorError("invalid_capacity", "Worker elastic limit is below existing elastic slots");
        }
        const created: WorkerSlot[] = [];
        let existing = slotsForGroup(haGroupId);
        while (existing.filter((slot) => slot.capacityKind === "resident").length < residentSlots) {
          const ordinal = existing.filter((slot) => slot.capacityKind === "resident").length;
          created.push(ensureSlot(haGroupId, "resident", ordinal));
          existing = slotsForGroup(haGroupId);
        }
        input.database.execute(`
          INSERT INTO gateway_worker_capacity (ha_group_id, resident_slots, elastic_limit, updated_at)
          VALUES (?, ?, ?, ?)
          ON CONFLICT(ha_group_id) DO UPDATE SET
            resident_slots = excluded.resident_slots,
            elastic_limit = excluded.elastic_limit,
            updated_at = excluded.updated_at
        `, haGroupId, residentSlots, elasticLimit, now().toISOString());
        return created;
      });
    },
    async startTask({ taskId, fencingEpoch, checkpointRef, gatewaySession }) {
      assertFencing(fencingEpoch);
      const task = getTask(taskId);
      if (!task) throw supervisorError("worker_task_not_found", "Worker task was not reserved");
      if (task.fencingEpoch !== fencingEpoch) throw supervisorError("stale_fencing_epoch", "Worker fencing epoch is stale");
      if (!task.checkpointRef && !gatewaySession) {
        throw supervisorError("worker_session_required", "A new Worker task requires a gateway session");
      }
      const replacementCheckpoint = checkpointRef === undefined ? task.checkpointRef : checkpointRef;
      input.database.execute(`
        UPDATE gateway_worker_tasks SET checkpoint_ref = ?, updated_at = ? WHERE task_id = ?
      `, replacementCheckpoint, now().toISOString(), taskId);
      const refreshedTask = getTask(taskId)!;
      const slot = getSlot(task.slotId)!;
      assertNoImageDrift(slot.slotId);
      const frozenImage = freezeImageForTaskStart(input.workerImage, slot);
      // 新任务必须用新会话重启 Worker：已有 Pod 里的 session Secret 是上一次
      // 任务签发的一次性令牌，直接复用会让 Worker 拿到已撤销令牌并永久 401。
      const runtime = await input.runtime.start({
        slotId: slot.slotId,
        taskPath: refreshedTask.taskPath,
        projectSlug: refreshedTask.projectSlug,
        ...frozenImage,
        ...(gatewaySession ? { gatewaySession } : {}),
      });
      const updated = updateSlot(slot, {
        lifecycle: "running",
        previousLifecycle: null,
        health: "online",
        blockReason: null,
        runtimeId: runtime.runtimeId,
        imageReference: frozenImage.imageReference,
        imageDigest: frozenImage.imageDigest,
        imageVersionId: frozenImage.imageVersionId,
      });
      return leaseFor(refreshedTask, updated);
    },
    async resumeTask({ taskId, fencingEpoch }) {
      assertFencing(fencingEpoch);
      const task = getTask(taskId);
      if (!task) throw supervisorError("worker_task_not_found", "Worker task was not reserved");
      if (task.fencingEpoch !== fencingEpoch) throw supervisorError("stale_fencing_epoch", "Worker fencing epoch is stale");
      const slot = getSlot(task.slotId)!;
      assertNoImageDrift(slot.slotId);
      const updated = updateSlot(slot, {
        lifecycle: "running",
        previousLifecycle: null,
        health: "online",
        blockReason: null,
      });
      return leaseFor(task, updated);
    },
    async checkpointTask({ taskId, slotId, fencingEpoch, checkpointRef, checkpoint }) {
      assertFencing(fencingEpoch);
      const task = getTask(taskId);
      if (!task) throw supervisorError("worker_task_not_found", "Worker task was not reserved");
      if (task.fencingEpoch !== fencingEpoch) throw supervisorError("stale_fencing_epoch", "Worker fencing epoch is stale");
      if (task.slotId !== slotId) throw supervisorError("worker_slot_mismatch", "Worker task does not belong to the slot");
      input.database.execute(`
        UPDATE gateway_worker_tasks SET checkpoint_ref = ?, checkpoint_json = ?, updated_at = ?
        WHERE task_id = ? AND slot_id = ?
      `, checkpointRef, JSON.stringify(checkpoint), now().toISOString(), taskId, slotId);
      return leaseFor(getTask(taskId)!, getSlot(slotId)!);
    },
    async markBlocked({ slotId, reason, fencingEpoch }) {
      assertFencing(fencingEpoch);
      const slot = getSlot(slotId);
      if (!slot) throw supervisorError("worker_slot_not_found", "Worker slot was not found");
      const task = slot.currentTaskId ? getTask(slot.currentTaskId) : null;
      if (task && task.fencingEpoch !== fencingEpoch) throw supervisorError("stale_fencing_epoch", "Worker fencing epoch is stale");
      const updated = updateSlot(slot, {
        lifecycle: "blocked",
        previousLifecycle: slot.lifecycle === "blocked" ? slot.previousLifecycle : slot.lifecycle,
        blockReason: reason,
      });
      return task ? leaseFor(task, updated) : {
        taskId: "",
        slotId,
        haGroupId: slot.haGroupId,
        capacityKind: slot.capacityKind,
        lifecycle: updated.lifecycle,
        health: updated.health,
        taskPath: "",
        checkpointRef: null,
        fencingEpoch,
      };
    },
    async restartSlot({ slotId, fencingEpoch }) {
      assertFencing(fencingEpoch);
      const slot = getSlot(slotId);
      if (!slot) throw supervisorError("worker_slot_not_found", "Worker slot was not found");
      const task = slot.currentTaskId ? getTask(slot.currentTaskId) : null;
      if (task && task.fencingEpoch !== fencingEpoch) throw supervisorError("stale_fencing_epoch", "Worker fencing epoch is stale");
      const restarting = updateSlot(slot, {
        lifecycle: "restarting",
        previousLifecycle: slot.lifecycle,
        health: "degraded",
        blockReason: null,
      });
      const frozenImage = freezeImageForRestart(input.workerImage, slot);
      const runtime = await input.runtime.restart({
        slotId,
        taskPath: task ? resolveTaskPath({ projectSlug: task.projectSlug, taskShortId: task.taskShortId }, "/data") : "/data",
        ...frozenImage,
      });
      const priorLifecycle = task ? restarting.previousLifecycle ?? "running" : "idle";
      const updated = updateSlot(restarting, {
        lifecycle: task ? priorLifecycle : "idle",
        previousLifecycle: null,
        health: "online",
        runtimeId: runtime.runtimeId,
        imageReference: frozenImage.imageReference,
        imageDigest: frozenImage.imageDigest,
        imageVersionId: frozenImage.imageVersionId,
      });
      return task ? leaseFor(task, updated) : {
        taskId: "",
        slotId,
        haGroupId: updated.haGroupId,
        capacityKind: updated.capacityKind,
        lifecycle: updated.lifecycle,
        health: updated.health,
        taskPath: `${input.dataRoot}/`,
        checkpointRef: null,
        fencingEpoch,
      };
    },
    async releaseTask({ taskId, fencingEpoch, reason: _reason }) {
      assertFencing(fencingEpoch);
      const task = getTask(taskId);
      if (!task) return;
      if (task.fencingEpoch !== fencingEpoch) throw supervisorError("stale_fencing_epoch", "Worker fencing epoch is stale");
      const slot = getSlot(task.slotId);
      if (slot?.runtimeId) {
        await input.runtime.destroy({ slotId: slot.slotId, runtimeId: slot.runtimeId });
      }
      input.database.transaction(() => {
        input.database.execute("DELETE FROM gateway_worker_tasks WHERE task_id = ?", taskId);
        input.onTaskReleased?.({ taskId, reason: _reason });
        if (slot) {
          input.database.execute(`
            UPDATE gateway_worker_slots SET lifecycle = 'idle', previous_lifecycle = NULL,
              health = 'online', block_reason = NULL, current_task_id = NULL, runtime_id = NULL, updated_at = ?
            WHERE slot_id = ?
          `, now().toISOString(), slot.slotId);
        }
      });
    },
    async releaseSlot({ slotId, fencingEpoch, reason }) {
      const slot = getSlot(slotId);
      if (!slot) throw supervisorError("worker_slot_not_found", "Worker slot was not found");
      if (slot.currentTaskId) {
        await this.releaseTask({ taskId: slot.currentTaskId, fencingEpoch, reason });
      }
      assertFencing(fencingEpoch);
      updateSlot(getSlot(slotId)!, { lifecycle: "idle", previousLifecycle: null, blockReason: null });
    },
    async destroySlot({ slotId, fencingEpoch }) {
      assertFencing(fencingEpoch);
      const slot = getSlot(slotId);
      if (!slot) return;
      if (slot.currentTaskId) throw supervisorError("worker_slot_occupied", "A Worker slot with an active task cannot be destroyed");
      updateSlot(slot, { lifecycle: "terminating" });
      await input.runtime.destroy({ slotId, runtimeId: slot.runtimeId });
      input.database.execute("DELETE FROM gateway_worker_slots WHERE slot_id = ?", slotId);
      // 槽位已不存在，长期凭据必须同步失效；否则重建同名槽位前后旧令牌仍可换会话。
      input.onSlotDestroyed?.(slotId);
    },
    async enterStorageMaintenance({ fencingEpoch }) {
      assertFencing(fencingEpoch);
      const slots = input.database.queryAll("SELECT * FROM gateway_worker_slots").map(slotFromRow);
      for (const slot of slots) {
        updateSlot(slot, {
          lifecycle: slot.currentTaskId ? "blocked" : "maintenance",
          previousLifecycle: slot.lifecycle,
          blockReason: "storage_maintenance",
        });
      }
    },
    async resumeAfterStorageRemount({ fencingEpoch }) {
      assertFencing(fencingEpoch);
      const slots = input.database.queryAll("SELECT * FROM gateway_worker_slots").map(slotFromRow);
      for (const slot of slots) {
        const previous = slot.previousLifecycle;
        const lifecycle: WorkerLifecycle = slot.currentTaskId
          ? previous && previous !== "maintenance" && previous !== "blocked" ? previous : "running"
          : "idle";
        updateSlot(slot, { lifecycle, previousLifecycle: null, blockReason: null, health: "online" });
      }
    },
    async assignmentForTask({ taskId, modelEntry, fencingEpoch }) {
      assertFencing(fencingEpoch);
      const task = getTask(taskId);
      if (!task) throw supervisorError("worker_task_not_found", "Worker task was not reserved");
      if (task.fencingEpoch !== fencingEpoch) throw supervisorError("stale_fencing_epoch", "Worker fencing epoch is stale");
      const slot = getSlot(task.slotId);
      if (!slot) throw supervisorError("worker_slot_not_found", "Worker slot was not found");
      const assignment: GatewayAssignment = {
        version: 1,
        taskId: task.taskId,
        slotId: task.slotId,
        taskShortId: task.taskShortId,
        taskPath: resolveTaskPath({ projectSlug: task.projectSlug, taskShortId: task.taskShortId }, "/data"),
        modelEntry,
        capabilities: task.capabilities,
        checkpointRef: task.checkpointRef,
      };
      validateGatewayAssignment(assignment);
      return assignment;
    },
    getSlot,
    activeTasksForSlot(slotId) {
      const row = input.database.queryOne("SELECT COUNT(*) AS count FROM gateway_worker_tasks WHERE slot_id = ?", slotId);
      return Number(row?.count ?? 0);
    },
  };
}

function compatible(slot: WorkerSlot, capabilities: readonly string[]): boolean {
  return capabilities.every((capability) => slot.capabilities.length === 0 || slot.capabilities.includes(capability));
}

function freezeImageForTaskStart(
  workerImage: FrozenWorkerImage | (() => FrozenWorkerImage | null) | undefined,
  slot: WorkerSlot,
): FrozenWorkerImage {
  if (slot.runtimeId && slot.imageReference && slot.imageDigest && slot.imageVersionId) {
    return {
      imageReference: slot.imageReference,
      imageDigest: slot.imageDigest,
      imageVersionId: slot.imageVersionId,
    };
  }
  const selected = typeof workerImage === "function" ? workerImage() : workerImage;
  return validateFrozenImage(selected);
}

function freezeImageForRestart(
  workerImage: FrozenWorkerImage | (() => FrozenWorkerImage | null) | undefined,
  slot: WorkerSlot,
): FrozenWorkerImage {
  if (slot.imageReference && slot.imageDigest && slot.imageVersionId) {
    return {
      imageReference: slot.imageReference,
      imageDigest: slot.imageDigest,
      imageVersionId: slot.imageVersionId,
    };
  }
  const selected = typeof workerImage === "function" ? workerImage() : workerImage;
  return validateFrozenImage(selected);
}

function validateFrozenImage(workerImage: FrozenWorkerImage | null | undefined): FrozenWorkerImage {
  if (!workerImage
    || !/^[^\s]+@sha256:[a-f0-9]{64}$/u.test(workerImage.imageReference)
    || !/^sha256:[a-f0-9]{64}$/u.test(workerImage.imageDigest)
    || !workerImage.imageReference.endsWith(`@${workerImage.imageDigest}`)
    || !/^[a-f0-9]{32}$/u.test(workerImage.imageVersionId)) {
    throw supervisorError("worker_image_version_required", "A selectable Worker image version is required to start a Worker");
  }
  return { ...workerImage };
}

function leaseForEmptySlot(slot: WorkerSlot, fencingEpoch: number): SlotLease {
  return {
    taskId: "",
    slotId: slot.slotId,
    haGroupId: slot.haGroupId,
    capacityKind: slot.capacityKind,
    lifecycle: slot.lifecycle,
    health: slot.health,
    taskPath: "/data",
    checkpointRef: null,
    fencingEpoch,
  };
}

function slotFromRow(row: Record<string, unknown>): WorkerSlot {
  const lifecycle = String(row.lifecycle);
  const previous = row.previous_lifecycle === null ? null : String(row.previous_lifecycle);
  if (!isWorkerLifecycle(lifecycle) || (previous !== null && !isWorkerLifecycle(previous))) {
    throw supervisorError("worker_slot_corrupt", "Worker slot lifecycle is invalid");
  }
  return {
    slotId: String(row.slot_id),
    haGroupId: String(row.ha_group_id),
    capacityKind: String(row.capacity_kind) as WorkerSlot["capacityKind"],
    lifecycle,
    previousLifecycle: previous,
    health: String(row.health) as WorkerSlot["health"],
    blockReason: row.block_reason === null ? null : String(row.block_reason) as WorkerBlockReason,
    capabilities: JSON.parse(String(row.capabilities_json)) as string[],
    currentTaskId: row.current_task_id === null ? null : String(row.current_task_id),
    runtimeId: row.runtime_id === null ? null : String(row.runtime_id),
    imageReference: row.image_reference === null ? null : String(row.image_reference),
    imageDigest: row.image_digest === null ? null : String(row.image_digest),
    imageVersionId: row.image_version_id === null ? null : String(row.image_version_id),
    updatedAt: String(row.updated_at),
  };
}

function taskFromRow(row: Record<string, unknown>): WorkerTaskSlot {
  return {
    taskId: String(row.task_id),
    slotId: String(row.slot_id),
    haGroupId: String(row.ha_group_id),
    projectSlug: String(row.project_slug),
    taskShortId: String(row.task_short_id),
    taskPath: String(row.task_path),
    capabilities: JSON.parse(String(row.capabilities_json)) as string[],
    checkpointRef: row.checkpoint_ref === null ? null : String(row.checkpoint_ref),
    checkpoint: row.checkpoint_json === null ? null : JSON.parse(String(row.checkpoint_json)),
    fencingEpoch: Number(row.fencing_epoch),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

function supervisorError(code: string, message: string): Error & { code: string } {
  return Object.assign(new Error(message), { code });
}

function validateGatewayAssignment(assignment: GatewayAssignment): void {
  const modelEntry = new URL(assignment.modelEntry);
  if ((modelEntry.protocol !== "http:" && modelEntry.protocol !== "https:")
    || modelEntry.username
    || modelEntry.password
    || modelEntry.search
    || modelEntry.hash) {
    throw supervisorError("gateway_assignment_invalid", "Gateway assignment model entry is invalid");
  }
  if (!/^[a-f0-9]{32}$/u.test(assignment.slotId)
    || !/^[A-Z][A-Z0-9]{1,31}\d+$/u.test(assignment.taskShortId)
    || assignment.taskPath !== `/data/${assignment.taskPath.split("/")[2]}/${assignment.taskShortId}`
    || !assignment.capabilities.every((capability) => gatewayCapabilityPattern.test(capability))) {
    throw supervisorError("gateway_assignment_invalid", "Gateway assignment is invalid");
  }
}
