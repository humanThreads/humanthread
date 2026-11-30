import { createHash } from "node:crypto";

export interface LegacyReleaseSnapshotItem { taskId: string; taskBranch: string }
export interface LegacyExternalReceipt { id: string; kind: string; status: "succeeded" | "pending" | "failed" }
export interface LegacyReleasePlan {
  id: string;
  projectId: string;
  name: string;
  status: "draft" | "running" | "succeeded" | "failed" | "cancelled";
  snapshot: LegacyReleaseSnapshotItem[];
  loopRunId: string;
  autoReady: boolean;
  automationGrantIds: string[];
  externalReceipts: LegacyExternalReceipt[];
}

export interface MigratedReleasePlan {
  releaseId: string;
  contractVersion: number;
  snapshot: LegacyReleaseSnapshotItem[];
  status: "ready" | "draft" | "disabled";
}

export type DisabledLegacyReleasePlan = Omit<LegacyReleasePlan, "status"> & { status: "disabled" };

export interface ReleaseMigrationPlan {
  migrationId: string;
  legacyPlan: DisabledLegacyReleasePlan;
  target: MigratedReleasePlan;
  externalReceipts: LegacyExternalReceipt[];
  autoReady: false;
  blockers: string[];
  rollbackSnapshot: LegacyReleasePlan;
}

export interface ReleaseObservation { releaseId: string; source: "legacy" | "target" }

const digest = (parts: readonly string[]): string => createHash("md5").update(parts.join("\0")).digest("hex");

export function planReleaseMigration(input: {
  legacyPlan: LegacyReleasePlan;
  target: { releaseId: string; contractVersion: number };
  now: string;
}): ReleaseMigrationPlan {
  if (Number.isNaN(Date.parse(input.now))) throw new Error("release_migration_invalid: now");
  const legacy = input.legacyPlan;
  const blockers: string[] = [];
  if (legacy.status === "running") blockers.push("legacy_release_running");
  for (const receipt of legacy.externalReceipts) {
    if (receipt.status === "pending") blockers.push(`external_receipt_pending:${receipt.id}`);
    if (receipt.status === "failed") blockers.push(`external_receipt_failed:${receipt.id}`);
  }
  const ready = legacy.status === "succeeded" && blockers.length === 0;
  return {
    migrationId: digest(["humanthread.release.migration", legacy.projectId, legacy.id, input.target.releaseId]),
    legacyPlan: { ...legacy, status: "disabled" },
    target: {
      releaseId: input.target.releaseId,
      contractVersion: input.target.contractVersion,
      snapshot: legacy.snapshot.map((item) => ({ ...item })),
      status: ready ? "ready" : "draft",
    },
    externalReceipts: legacy.externalReceipts.map((receipt) => ({ ...receipt })),
    autoReady: false,
    blockers,
    rollbackSnapshot: { ...legacy, snapshot: legacy.snapshot.map((item) => ({ ...item })) },
  };
}

export function verifyReleaseMigration(
  plan: ReleaseMigrationPlan,
  observation: { publishEvents: readonly ReleaseObservation[] },
): { ok: boolean; duplicates: string[]; unexpected: string[]; missing: string[] } {
  const ids = observation.publishEvents.map((event) => event.releaseId);
  const duplicates = [...new Set(ids.filter((id, index) => ids.indexOf(id) !== index))];
  const unexpected = [...new Set(ids.filter((id) => id === plan.legacyPlan.id || id !== plan.target.releaseId))];
  const missing = ids.includes(plan.target.releaseId) ? [] : [plan.target.releaseId];
  return { ok: duplicates.length === 0 && unexpected.length === 0 && missing.length === 0, duplicates, unexpected, missing };
}

export function rollbackReleaseMigration(plan: ReleaseMigrationPlan): {
  legacyPlan: LegacyReleasePlan;
  target: MigratedReleasePlan;
  reason: "rollback";
} {
  return {
    legacyPlan: { ...plan.rollbackSnapshot },
    target: { ...plan.target, status: "disabled" },
    reason: "rollback",
  };
}
