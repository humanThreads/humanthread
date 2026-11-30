import { createHash } from "node:crypto";

import { prisma } from "./prisma";

export interface RecoveryStateDto {
  policy: {
    version: string;
    frozenAt: string;
    levels: string[];
    allowedReworkRoutes: string[];
    fallbackCapabilities: string[];
    maxAttempts: number;
    maxCost: string;
    maxDurationMinutes: number;
    manualApprovalRequired: boolean;
  } | null;
  decisions: Array<{
    id: string;
    at: string;
    disposition: "auto-recover" | "manual-required" | "side-effect-blocked" | "terminated" | "recovered";
    level: string;
    reasonCode: string;
    evidence: string[];
    nextStep: string;
    actor: "automatic" | "human";
  }>;
  remaining: { attempts: number; cost: string; durationMinutes: number };
  sideEffectBlocked: boolean;
}

interface RecoveryDb {
  recoveryPolicy: { findFirst(args: unknown): Promise<Record<string, any> | null> };
}

const DISPOSITION = new Set(["auto-recover", "manual-required", "side-effect-blocked", "terminated", "recovered"]);

export async function getRecoveryState(input: { projectId: string; db?: RecoveryDb }): Promise<RecoveryStateDto> {
  const db = (input.db ?? prisma) as unknown as RecoveryDb;
  const policy = await db.recoveryPolicy.findFirst({
    where: { projectId: input.projectId },
    orderBy: [{ createdAt: "desc" }, { id: "asc" }],
    include: { decisions: { orderBy: [{ createdAt: "desc" }, { id: "asc" }], take: 50 } },
  });
  if (!policy) return { policy: null, decisions: [], remaining: { attempts: 0, cost: "未接入", durationMinutes: 0 }, sideEffectBlocked: false };
  const decisions = (policy.decisions ?? []).map((decision: Record<string, any>) => ({
    id: String(decision.id),
    at: new Date(decision.createdAt).toISOString(),
    disposition: DISPOSITION.has(String(decision.disposition)) ? String(decision.disposition) as RecoveryStateDto["decisions"][number]["disposition"] : "manual-required",
    level: String(decision.level),
    reasonCode: String(decision.reasonCode),
    evidence: Array.isArray(decision.evidence) ? decision.evidence.filter((item: unknown): item is string => typeof item === "string") : [],
    nextStep: String(decision.nextStep),
    actor: decision.actor === "human" ? "human" as const : "automatic" as const,
  }));
  return {
    policy: {
      version: String(policy.version),
      frozenAt: new Date(policy.frozenAt).toISOString(),
      levels: stringList(policy.levels),
      allowedReworkRoutes: stringList(policy.allowedReworkRoutes),
      fallbackCapabilities: stringList(policy.fallbackCapabilities),
      maxAttempts: Number(policy.maxAttempts ?? 1),
      maxCost: String(policy.maxCost ?? "未设置"),
      maxDurationMinutes: Number(policy.maxDurationMinutes ?? 30),
      manualApprovalRequired: policy.manualApprovalRequired !== false,
    },
    decisions,
    remaining: {
      attempts: Number(policy.maxAttempts ?? 0),
      cost: String(policy.maxCost ?? "未接入"),
      durationMinutes: Number(policy.maxDurationMinutes ?? 0),
    },
    sideEffectBlocked: decisions.some((decision: RecoveryStateDto["decisions"][number]) => decision.disposition === "side-effect-blocked"),
  };
}

function stringList(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
}

export async function freezeRecoveryPolicy(input: {
  projectId: string;
  levels: string[];
  allowedReworkRoutes: string[];
  fallbackCapabilities: string[];
  maxAttempts: number;
  maxCost: string;
  maxDurationMinutes: number;
  manualApprovalRequired: boolean;
  version?: string;
  db?: { recoveryPolicy: { create(args: unknown): Promise<Record<string, any>> } };
}): Promise<RecoveryStateDto> {
  const levels = input.levels.filter((level) => /^L[0-4]$/u.test(level));
  if (levels.length === 0) throw Object.assign(new Error("恢复层级不能为空"), { code: "recovery_levels_required" });
  if (!Number.isSafeInteger(input.maxAttempts) || input.maxAttempts < 1 || input.maxAttempts > 10) {
    throw Object.assign(new Error("尝试预算必须在 1-10 之间"), { code: "recovery_attempts_invalid" });
  }
  if (!Number.isSafeInteger(input.maxDurationMinutes) || input.maxDurationMinutes < 1) {
    throw Object.assign(new Error("时长预算必须大于 0"), { code: "recovery_duration_invalid" });
  }
  const db = (input.db ?? prisma) as unknown as { recoveryPolicy: { create(args: unknown): Promise<Record<string, any>> } };
  const id = createHash("md5").update(`recovery\0${input.projectId}\0${Date.now()}\0${Math.random()}`).digest("hex");
  const version = input.version ?? `rp-${new Date().toISOString()}`;
  const row = await db.recoveryPolicy.create({
    data: {
      id,
      projectId: input.projectId,
      version,
      levels,
      allowedReworkRoutes: input.allowedReworkRoutes,
      fallbackCapabilities: input.fallbackCapabilities,
      maxAttempts: input.maxAttempts,
      maxCost: input.maxCost.slice(0, 64),
      maxDurationMinutes: input.maxDurationMinutes,
      manualApprovalRequired: input.manualApprovalRequired,
      frozenAt: new Date(),
    },
  });
  return {
    policy: {
      version: String(row.version), frozenAt: new Date(row.frozenAt).toISOString(), levels,
      allowedReworkRoutes: input.allowedReworkRoutes, fallbackCapabilities: input.fallbackCapabilities,
      maxAttempts: input.maxAttempts, maxCost: input.maxCost,
      maxDurationMinutes: input.maxDurationMinutes, manualApprovalRequired: input.manualApprovalRequired,
    },
    decisions: [],
    remaining: { attempts: input.maxAttempts, cost: input.maxCost, durationMinutes: input.maxDurationMinutes },
    sideEffectBlocked: false,
  };
}
