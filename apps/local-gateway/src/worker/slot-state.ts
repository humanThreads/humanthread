import { createHash } from "node:crypto";

export const WORKER_HEALTH_VALUES = ["online", "degraded", "offline"] as const;
export const WORKER_LIFECYCLE_VALUES = [
  "dormant",
  "provisioning",
  "idle",
  "assigned",
  "preparing",
  "running",
  "blocked",
  "restarting",
  "maintenance",
  "quarantined",
  "terminating",
] as const;
export const WORKER_BLOCK_REASONS = [
  "platform_unreachable",
  "gateway_unreachable",
  "upstream_unavailable",
  "rate_limited",
  "budget_exhausted",
  "approval_pending",
  "storage_maintenance",
  "waiting_resume",
  "task_stalled",
  "credential_required",
] as const;

export type WorkerHealth = (typeof WORKER_HEALTH_VALUES)[number];
export type WorkerLifecycle = (typeof WORKER_LIFECYCLE_VALUES)[number];
export type WorkerBlockReason = (typeof WORKER_BLOCK_REASONS)[number];
export type WorkerCapacityKind = "resident" | "elastic";

export interface WorkerSlot {
  slotId: string;
  haGroupId: string;
  capacityKind: WorkerCapacityKind;
  lifecycle: WorkerLifecycle;
  previousLifecycle: WorkerLifecycle | null;
  health: WorkerHealth;
  blockReason: WorkerBlockReason | null;
  capabilities: string[];
  currentTaskId: string | null;
  runtimeId: string | null;
  imageReference: string | null;
  imageDigest: string | null;
  imageVersionId: string | null;
  updatedAt: string;
}

export interface WorkerTaskSlot {
  taskId: string;
  slotId: string;
  haGroupId: string;
  projectSlug: string;
  taskShortId: string;
  taskPath: string;
  capabilities: string[];
  checkpointRef: string | null;
  checkpoint: unknown;
  fencingEpoch: number;
  createdAt: string;
  updatedAt: string;
}

export interface SlotLease {
  taskId: string;
  slotId: string;
  haGroupId: string;
  capacityKind: WorkerCapacityKind;
  lifecycle: WorkerLifecycle;
  health: WorkerHealth;
  taskPath: string;
  checkpointRef: string | null;
  fencingEpoch: number;
}

export interface PrepareTaskInput {
  taskId: string;
  haGroupId: string;
  projectSlug: string;
  taskShortId: string;
  capabilities: readonly string[];
  checkpointRef?: string | null;
  checkpoint?: unknown;
  fencingEpoch: number;
}

export function workerSlotId(input: {
  haGroupId: string;
  capacityKind: WorkerCapacityKind;
  ordinal: number;
}): string {
  return createHash("md5")
    .update([input.haGroupId, input.capacityKind, String(input.ordinal)].join("\u0000"))
    .digest("hex");
}

export function normalizeCapabilities(capabilities: readonly string[]): string[] {
  return [...new Set(capabilities.map((capability) => capability.trim()).filter(Boolean))].sort();
}

export function isWorkerBlockReason(value: string): value is WorkerBlockReason {
  return (WORKER_BLOCK_REASONS as readonly string[]).includes(value);
}

export function isWorkerLifecycle(value: string): value is WorkerLifecycle {
  return (WORKER_LIFECYCLE_VALUES as readonly string[]).includes(value);
}
