import { createHash } from "node:crypto";
import { Prisma, type PrismaClient } from "@prisma/client";
import {
  cancelCollaborationRequest as cancelDomainRequest,
  CollaborationContractError,
  createCollaborationRequest as createDomainRequest,
  recordCollaborationResult as recordDomainResult,
  startCollaborationAttempt as startDomainAttempt,
  type CollaborationAttempt,
  type CollaborationAttemptStatus,
  type CollaborationExecutionTarget,
  type CollaborationRequest,
  type CollaborationRequestStatus,
} from "@humanthread/orchestration-core";
import { prisma } from "./prisma";

export type CollaborationStoreErrorCode =
  | "collaboration_task_not_found"
  | "collaboration_request_not_found"
  | "collaboration_command_conflict"
  | "collaboration_concurrent_update"
  | "collaboration_attempt_not_found"
  | "collaboration_attempt_leased"
  | "collaboration_lease_owner_mismatch"
  | "collaboration_lease_expired"
  | "collaboration_lease_conflict"
  | "collaboration_lease_invalid"
  | "collaboration_budget_exceeded";

export class CollaborationStoreError extends Error {
  readonly code: CollaborationStoreErrorCode;

  constructor(code: CollaborationStoreErrorCode, message: string) {
    super(`${code}: ${message}`);
    this.name = "CollaborationStoreError";
    this.code = code;
  }
}

type RequestRow = Prisma.CollaborationRequestRecordGetPayload<{
  include: { attempts: true; receipts: true };
}>;
type AttemptRow = Prisma.CollaborationAttemptRecordGetPayload<{}>;

const COMMAND_DOMAIN = "humanthread.collaboration.command";
const ENTITY_DOMAIN = "humanthread.collaboration";

function md5(value: string): string {
  return createHash("md5").update(value).digest("hex");
}

function sha256(value: unknown): string {
  return createHash("sha256").update(canonicalJson(value)).digest("hex");
}

export function collaborationDigest(kind: string, value: string): string {
  return md5(`${ENTITY_DOMAIN}.${kind}\0${value}`);
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

function iso(value: Date | null | undefined): string | undefined {
  return value ? value.toISOString() : undefined;
}

function toDomainRequest(row: RequestRow): CollaborationRequest {
  return {
    id: row.id,
    projectId: row.projectDigest,
    taskId: row.taskDigest,
    createdBy: row.createdByDigest,
    status: row.status as CollaborationRequestStatus,
    revision: row.revision,
    attempts: row.attempts.map((attempt): CollaborationAttempt => ({
      id: attempt.id,
      requestId: attempt.requestId,
      attempt: attempt.attemptNo,
      actorId: attempt.actorDigest,
      capabilityVersionId: attempt.capabilityVersionDigest,
      executionTarget: attempt.executionTarget as CollaborationExecutionTarget,
      leaseGeneration: attempt.leaseGeneration,
      status: attempt.status as CollaborationAttemptStatus,
      requestRevision: attempt.requestRevision,
      startedAt: attempt.startedAt.toISOString(),
      ...(attempt.finishedAt ? { finishedAt: attempt.finishedAt.toISOString() } : {}),
      ...(attempt.resultFingerprint
        ? {
            result: {
              artifactVersion: attempt.artifactVersion ?? "",
              fingerprint: attempt.resultFingerprint,
              recordedAt: iso(attempt.finishedAt) ?? attempt.updatedAt.toISOString(),
            },
          }
        : {}),
    })),
    receipts: row.receipts.map((receipt) => ({
      commandId: receipt.commandIdDigest,
      kind: receipt.kind as "create_request" | "start_attempt" | "cancel_request",
      fingerprint: receipt.fingerprint,
      ...(receipt.attemptId ? { attemptId: receipt.attemptId } : {}),
    })),
  };
}

async function loadRequest(tx: Prisma.TransactionClient, requestId: string): Promise<RequestRow> {
  const row = await tx.collaborationRequestRecord.findUnique({
    where: { id: requestId },
    include: { attempts: { orderBy: { attemptNo: "asc" } }, receipts: { orderBy: { createdAt: "asc" } } },
  });
  if (!row) throw new CollaborationStoreError("collaboration_request_not_found", "协作请求不存在");
  return row;
}

function outboxData(input: {
  id: string;
  topic: string;
  aggregateType: string;
  aggregateId: string;
  payload: Prisma.InputJsonValue;
  now: Date;
}): Prisma.OutboxMessageCreateInput {
  return {
    id: input.id,
    topic: input.topic,
    aggregateType: input.aggregateType,
    aggregateId: input.aggregateId,
    payload: input.payload,
    availableAt: input.now,
  };
}

export interface CreateCollaborationRequestRecordInput {
  projectId: string;
  taskId: string;
  createdByUserId: string;
  commandId: string;
  questionSnapshot: Prisma.InputJsonValue;
  expectedArtifact?: Prisma.InputJsonValue;
  budgetVersion?: number;
  budgetLimitMicroUsd?: number;
  parentRequestId?: string;
}

export async function createCollaborationRequestRecord(
  input: CreateCollaborationRequestRecordInput,
  db: PrismaClient = prisma,
): Promise<{ requestId: string; created: boolean; status: string; revision: number }> {
  return db.$transaction(async (tx) => {
    const task = await tx.task.findFirst({ where: { id: input.taskId, projectId: input.projectId }, select: { id: true } });
    if (!task) throw new CollaborationStoreError("collaboration_task_not_found", "任务不存在或不属于该项目");
    const now = new Date();
    const commandKey = collaborationDigest("command", input.commandId);
    const domain = createDomainRequest({ projectId: input.projectId, taskId: input.taskId, createdBy: input.createdByUserId, commandId: commandKey });
    const budgetVersion = input.budgetVersion ?? 1;
    const budgetLimitMicroUsd = input.budgetLimitMicroUsd ?? 0;
    if (!Number.isInteger(budgetVersion) || budgetVersion < 1) throw new CollaborationStoreError("collaboration_command_conflict", "预算版本无效");
    if (!Number.isInteger(budgetLimitMicroUsd) || budgetLimitMicroUsd < 0) throw new CollaborationStoreError("collaboration_budget_exceeded", "预算上限无效");
    const existing = await tx.collaborationRequestRecord.findUnique({ where: { id: domain.id } });
    if (existing) {
      const same = canonicalJson(existing.questionSnapshot) === canonicalJson(input.questionSnapshot)
        && canonicalJson(existing.expectedArtifact) === canonicalJson(input.expectedArtifact ?? null)
        && existing.budgetVersion === budgetVersion
        && existing.budgetLimitMicroUsd === budgetLimitMicroUsd;
      if (!same) throw new CollaborationStoreError("collaboration_command_conflict", "同一命令携带了不同请求内容");
      return { requestId: existing.id, created: false, status: existing.status, revision: existing.revision };
    }
    await tx.collaborationRequestRecord.create({
      data: {
        id: domain.id,
        projectDigest: collaborationDigest("project", input.projectId),
        projectRef: input.projectId,
        taskDigest: collaborationDigest("task", input.taskId),
        createdByDigest: collaborationDigest("actor", input.createdByUserId),
        status: domain.status,
        revision: domain.revision,
        questionSnapshot: input.questionSnapshot,
        ...(input.expectedArtifact === undefined ? {} : { expectedArtifact: input.expectedArtifact }),
        budgetVersion,
        budgetLimitMicroUsd,
        ...(input.parentRequestId ? { parentRequestId: input.parentRequestId } : {}),
        budgetReservedMicroUsd: 0,
        budgetSpentMicroUsd: 0,
      },
    });
    await tx.collaborationCommandReceiptRecord.create({
      data: {
        id: collaborationDigest("receipt", `${domain.id}\0${commandKey}`),
        requestId: domain.id,
        commandIdDigest: commandKey,
        kind: "create_request",
        fingerprint: sha256({ questionSnapshot: input.questionSnapshot, expectedArtifact: input.expectedArtifact ?? null }),
      },
    });
    await tx.outboxMessage.create({
      data: outboxData({
        id: `collaboration:request:${domain.id}`,
        topic: "collaboration.request.created",
        aggregateType: "collaboration_request",
        aggregateId: domain.id,
        payload: { requestId: domain.id, projectDigest: collaborationDigest("project", input.projectId), taskDigest: collaborationDigest("task", input.taskId) },
        now,
      }),
    });
    return { requestId: domain.id, created: true, status: domain.status, revision: domain.revision };
  });
}

export interface StartCollaborationAttemptRecordInput {
  requestId: string;
  commandId: string;
  actorUserId: string;
  capabilityVersionId: string;
  authorizedCapabilityVersionId: string;
  executionTarget: CollaborationExecutionTarget;
  mode?: "parallel" | "retry";
  budgetReservationMicroUsd?: number;
  inputSnapshot?: Prisma.InputJsonValue;
  modelPolicySnapshot?: Prisma.InputJsonValue;
  resourceRequirements?: Prisma.InputJsonValue;
  inputArtifactVersions?: Prisma.InputJsonValue;
}

export async function startCollaborationAttemptRecord(
  input: StartCollaborationAttemptRecordInput,
  db: PrismaClient = prisma,
): Promise<{
  requestId: string;
  attemptId: string;
  attemptNo: number;
  leaseGeneration: number;
  revision: number;
  created: boolean;
}> {
  return db.$transaction(async (tx) => {
    const row = await loadRequest(tx, input.requestId);
    const domain = toDomainRequest(row);
    const commandKey = collaborationDigest("command", input.commandId);
    const actorDigest = collaborationDigest("actor", input.actorUserId);
    const capabilityDigest = collaborationDigest("capability", input.capabilityVersionId);
    const authorizedDigest = collaborationDigest("capability", input.authorizedCapabilityVersionId);
    const now = new Date();
    const next = startDomainAttempt(domain, {
      commandId: commandKey,
      actorId: actorDigest,
      capabilityVersionId: capabilityDigest,
      authorizedCapabilityVersionId: authorizedDigest,
      executionTarget: input.executionTarget,
      ...(input.mode === undefined ? {} : { mode: input.mode }),
      now: now.toISOString(),
    });
    if (next.request === domain) {
      return { requestId: domain.id, attemptId: next.attempt.id, attemptNo: next.attempt.attempt, leaseGeneration: next.attempt.leaseGeneration, revision: domain.revision, created: false };
    }
    const reservation = input.budgetReservationMicroUsd ?? 0;
    if (!Number.isInteger(reservation) || reservation < 0) throw new CollaborationStoreError("collaboration_budget_exceeded", "预算预留金额无效");
    if (row.budgetLimitMicroUsd > 0 && row.budgetReservedMicroUsd + reservation > row.budgetLimitMicroUsd) {
      throw new CollaborationStoreError("collaboration_budget_exceeded", "请求预算不足，不能开始新尝试");
    }
    const updated = await tx.collaborationRequestRecord.updateMany({
      where: { id: row.id, revision: row.revision },
      data: {
        status: next.request.status,
        revision: next.request.revision,
        budgetReservedMicroUsd: row.budgetReservedMicroUsd + reservation,
        updatedAt: now,
      },
    });
    if (updated.count !== 1) throw new CollaborationStoreError("collaboration_concurrent_update", "请求已被其他命令更新");
    if (input.mode === "retry") {
      await tx.collaborationAttemptRecord.updateMany({
        where: { requestId: row.id, status: "active", id: { not: next.attempt.id } },
        data: { status: "superseded", finishedAt: now, updatedAt: now },
      });
    }
    await tx.collaborationAttemptRecord.create({
      data: {
        id: next.attempt.id,
        requestId: row.id,
        attemptNo: next.attempt.attempt,
        actorDigest,
        capabilityVersionDigest: capabilityDigest,
        executionTarget: next.attempt.executionTarget,
        leaseGeneration: next.attempt.leaseGeneration,
        status: next.attempt.status,
        requestRevision: next.attempt.requestRevision,
        startedAt: now,
        ...(input.inputSnapshot === undefined ? {} : { inputSnapshot: input.inputSnapshot }),
        ...(input.modelPolicySnapshot === undefined ? {} : { modelPolicySnapshot: input.modelPolicySnapshot }),
        ...(input.resourceRequirements === undefined ? {} : { resourceRequirements: input.resourceRequirements }),
        ...(input.inputArtifactVersions === undefined ? {} : { inputArtifactVersions: input.inputArtifactVersions }),
      },
    });
    const receipt = next.request.receipts.find((item) => item.commandId === commandKey);
    if (!receipt) throw new CollaborationStoreError("collaboration_command_conflict", "缺少尝试命令回执");
    await tx.collaborationCommandReceiptRecord.create({
      data: {
        id: collaborationDigest("receipt", `${row.id}\0${commandKey}`),
        requestId: row.id,
        commandIdDigest: commandKey,
        kind: "start_attempt",
        fingerprint: receipt.fingerprint,
        attemptId: next.attempt.id,
      },
    });
    await tx.outboxMessage.create({
      data: outboxData({
        id: `collaboration:attempt:${next.attempt.id}:started`,
        topic: "collaboration.attempt.started",
        aggregateType: "collaboration_attempt",
        aggregateId: next.attempt.id,
        payload: { requestId: row.id, attemptId: next.attempt.id, attemptNo: next.attempt.attempt, executionTarget: next.attempt.executionTarget },
        now,
      }),
    });
    return { requestId: row.id, attemptId: next.attempt.id, attemptNo: next.attempt.attempt, leaseGeneration: next.attempt.leaseGeneration, revision: next.request.revision, created: true };
  });
}

export interface RecordCollaborationResultRecordInput {
  requestId: string;
  attemptId: string;
  leaseGeneration: number;
  capabilityVersionId?: string;
  authorizedCapabilityVersionId?: string;
  /** 已由协作仓库计算过的摘要；网关回传时避免二次哈希。 */
  capabilityVersionDigest?: string;
  authorizedCapabilityVersionDigest?: string;
  artifactVersion: string;
  fingerprint: string;
  status?: "succeeded" | "failed";
  budgetSpentMicroUsd?: number;
}

export async function recordCollaborationResultRecord(
  input: RecordCollaborationResultRecordInput,
  db: PrismaClient = prisma,
): Promise<{ requestId: string; attemptId: string; duplicate: boolean; taskEffect: "none"; revision: number }> {
  return db.$transaction(async (tx) => {
    const row = await loadRequest(tx, input.requestId);
    const domain = toDomainRequest(row);
    const now = new Date();
    const spent = input.budgetSpentMicroUsd ?? 0;
    if (!Number.isInteger(spent) || spent < 0) throw new CollaborationStoreError("collaboration_budget_exceeded", "预算结算金额无效");
    const result = recordDomainResult(domain, {
      attemptId: input.attemptId,
      leaseGeneration: input.leaseGeneration,
      capabilityVersionId: input.capabilityVersionDigest ?? collaborationDigest("capability", input.capabilityVersionId ?? ""),
      authorizedCapabilityVersionId: input.authorizedCapabilityVersionDigest ?? collaborationDigest("capability", input.authorizedCapabilityVersionId ?? ""),
      artifactVersion: input.artifactVersion,
      fingerprint: input.fingerprint,
      ...(input.status === undefined ? {} : { status: input.status }),
      now: now.toISOString(),
    });
    if (result.duplicate) {
      return { requestId: row.id, attemptId: result.attempt.id, duplicate: true, taskEffect: "none", revision: row.revision };
    }
    const updated = await tx.collaborationRequestRecord.updateMany({
      where: { id: row.id, revision: row.revision },
      data: {
        status: result.request.status,
        revision: result.request.revision,
        budgetSpentMicroUsd: row.budgetSpentMicroUsd + spent,
        updatedAt: now,
      },
    });
    if (updated.count !== 1) throw new CollaborationStoreError("collaboration_concurrent_update", "请求已被其他结果更新");
    const attemptUpdated = await tx.collaborationAttemptRecord.updateMany({
      where: { id: input.attemptId, requestId: row.id, status: "active", leaseGeneration: input.leaseGeneration },
      data: {
        status: result.attempt.status,
        artifactVersion: result.attempt.result?.artifactVersion ?? null,
        resultFingerprint: result.attempt.result?.fingerprint ?? null,
        resultSnapshot: result.attempt.result ? { ...result.attempt.result } : Prisma.JsonNull,
        finishedAt: now,
        updatedAt: now,
      },
    });
    if (attemptUpdated.count !== 1) throw new CollaborationStoreError("collaboration_concurrent_update", "尝试已被其他结果更新");
    await tx.outboxMessage.create({
      data: outboxData({
        // 同一 attempt 在同一代次上可能收到多次结果重试（如 Worker 重连后重报），
        // 结果 outbox 主键要包含结果指纹，避免重试撞主键。
        id: `collaboration:attempt:${input.attemptId}:result:${input.leaseGeneration}:${sha256({ artifactVersion: input.artifactVersion, fingerprint: input.fingerprint }).slice(0, 16)}`,
        topic: "collaboration.attempt.result",
        aggregateType: "collaboration_attempt",
        aggregateId: input.attemptId,
        payload: { requestId: row.id, attemptId: input.attemptId, status: result.attempt.status, artifactVersion: result.attempt.result?.artifactVersion ?? null, fingerprint: result.attempt.result?.fingerprint ?? null },
        now,
      }),
    });
    return { requestId: row.id, attemptId: input.attemptId, duplicate: false, taskEffect: "none", revision: result.request.revision };
  });
}

export interface CancelCollaborationRequestRecordInput {
  requestId: string;
  commandId: string;
  reason: string;
}

export async function cancelCollaborationRequestRecord(
  input: CancelCollaborationRequestRecordInput,
  db: PrismaClient = prisma,
): Promise<{ requestId: string; cancelled: boolean; revision: number }> {
  return db.$transaction(async (tx) => {
    const row = await loadRequest(tx, input.requestId);
    const domain = toDomainRequest(row);
    const commandKey = collaborationDigest("command", input.commandId);
    const now = new Date();
    const next = cancelDomainRequest(domain, { commandId: commandKey, reason: input.reason, now: now.toISOString() });
    if (next === domain) return { requestId: row.id, cancelled: row.status === "cancelled", revision: row.revision };
    const updated = await tx.collaborationRequestRecord.updateMany({
      where: { id: row.id, revision: row.revision },
      data: { status: next.status, revision: next.revision, updatedAt: now },
    });
    if (updated.count !== 1) throw new CollaborationStoreError("collaboration_concurrent_update", "请求已被其他命令更新");
    await tx.collaborationAttemptRecord.updateMany({
      where: { requestId: row.id, status: "active" },
      data: { status: "cancelled", finishedAt: now, updatedAt: now },
    });
    const receipt = next.receipts.find((item) => item.commandId === commandKey);
    if (!receipt) throw new CollaborationStoreError("collaboration_command_conflict", "缺少取消命令回执");
    await tx.collaborationCommandReceiptRecord.create({
      data: {
        id: collaborationDigest("receipt", `${row.id}\0${commandKey}`),
        requestId: row.id,
        commandIdDigest: commandKey,
        kind: "cancel_request",
        fingerprint: receipt.fingerprint,
      },
    });
    await tx.outboxMessage.create({
      data: outboxData({
        id: `collaboration:request:${row.id}:cancelled`,
        topic: "collaboration.request.cancelled",
        aggregateType: "collaboration_request",
        aggregateId: row.id,
        payload: { requestId: row.id, reason: input.reason },
        now,
      }),
    });
    return { requestId: row.id, cancelled: true, revision: next.revision };
  });
}
export interface ClaimCollaborationAttemptRecordInput {
  requestId: string;
  attemptId: string;
  commandId: string;
  workerId: string;
  expectedLeaseGeneration: number;
  leaseDurationMs: number;
}

function validateLease(input: { expectedLeaseGeneration: number; leaseDurationMs: number }): void {
  if (!Number.isInteger(input.expectedLeaseGeneration) || input.expectedLeaseGeneration < 1) {
    throw new CollaborationStoreError("collaboration_lease_invalid", "期望租约代次无效");
  }
  if (!Number.isInteger(input.leaseDurationMs) || input.leaseDurationMs < 1_000 || input.leaseDurationMs > 86_400_000) {
    throw new CollaborationStoreError("collaboration_lease_invalid", "租约时长无效");
  }
}

export async function claimCollaborationAttemptRecord(
  input: ClaimCollaborationAttemptRecordInput,
  db: PrismaClient = prisma,
): Promise<{ attemptId: string; leaseGeneration: number; leaseExpiresAt: string; duplicate: boolean }> {
  validateLease(input);
  return db.$transaction(async (tx) => {
    const row = await loadRequest(tx, input.requestId);
    if (row.status === "cancelled") throw new CollaborationContractError("request_cancelled", "请求已取消");
    const attemptRow = row.attempts.find((attempt) => attempt.id === input.attemptId);
    if (!attemptRow) throw new CollaborationStoreError("collaboration_attempt_not_found", "尝试不存在");
    if (attemptRow.status !== "active") throw new CollaborationStoreError("collaboration_attempt_not_found", "尝试不在可认领状态");
    const commandKey = collaborationDigest("command", input.commandId);
    const workerDigest = collaborationDigest("worker", input.workerId);
    const now = new Date();
    const existingReceipt = row.receipts.find((receipt) => receipt.commandIdDigest === commandKey);
    if (existingReceipt) {
      if (existingReceipt.kind !== "claim_attempt" || existingReceipt.attemptId !== input.attemptId) {
        throw new CollaborationStoreError("collaboration_command_conflict", "同一命令携带了不同认领载荷");
      }
      return {
        attemptId: input.attemptId,
        leaseGeneration: attemptRow.leaseGeneration,
        leaseExpiresAt: (attemptRow.leaseExpiresAt ?? attemptRow.updatedAt).toISOString(),
        duplicate: true,
      };
    }
    if (attemptRow.leaseOwnerDigest && attemptRow.leaseExpiresAt && attemptRow.leaseExpiresAt.getTime() > now.getTime()) {
      throw new CollaborationStoreError("collaboration_attempt_leased", "尝试已被其他执行者持有有效租约");
    }
    if (attemptRow.leaseGeneration !== input.expectedLeaseGeneration) {
      throw new CollaborationStoreError("collaboration_lease_conflict", "租约代次已变化");
    }
    const leaseExpiresAt = new Date(now.getTime() + input.leaseDurationMs);
    const updated = await tx.collaborationAttemptRecord.updateMany({
      where: { id: input.attemptId, requestId: row.id, status: "active", leaseGeneration: input.expectedLeaseGeneration },
      data: {
        leaseGeneration: input.expectedLeaseGeneration + 1,
        leaseOwnerDigest: workerDigest,
        leaseExpiresAt,
        claimedAt: now,
        lastHeartbeatAt: now,
        updatedAt: now,
      },
    });
    if (updated.count !== 1) throw new CollaborationStoreError("collaboration_lease_conflict", "租约已被其他执行者更新");
    await tx.collaborationCommandReceiptRecord.create({
      data: {
        id: collaborationDigest("receipt", `${row.id} ${commandKey}`),
        requestId: row.id,
        commandIdDigest: commandKey,
        kind: "claim_attempt",
        fingerprint: sha256({ attemptId: input.attemptId, workerDigest, leaseGeneration: input.expectedLeaseGeneration, leaseDurationMs: input.leaseDurationMs }),
        attemptId: input.attemptId,
      },
    });
    await tx.outboxMessage.create({
      data: outboxData({
        // outbox 主键必须包含这次认领命令本身：同一 attempt 在同一代次上
        // 可能先被释放（租约过期/撤销）再被重新认领，仅用 attempt+代次会冲突。
        id: `collaboration:attempt:${input.attemptId}:claimed:${collaborationDigest("claim", input.commandId)}`,
        topic: "collaboration.attempt.claimed",
        aggregateType: "collaboration_attempt",
        aggregateId: input.attemptId,
        payload: { requestId: row.id, attemptId: input.attemptId, leaseGeneration: input.expectedLeaseGeneration + 1, leaseExpiresAt: leaseExpiresAt.toISOString() },
        now,
      }),
    });
    return { attemptId: input.attemptId, leaseGeneration: input.expectedLeaseGeneration + 1, leaseExpiresAt: leaseExpiresAt.toISOString(), duplicate: false };
  });
}

export interface RenewCollaborationAttemptLeaseRecordInput {
  requestId: string;
  attemptId: string;
  commandId: string;
  workerId: string;
  expectedLeaseGeneration: number;
  leaseDurationMs: number;
}

export async function renewCollaborationAttemptLeaseRecord(
  input: RenewCollaborationAttemptLeaseRecordInput,
  db: PrismaClient = prisma,
): Promise<{ attemptId: string; leaseGeneration: number; leaseExpiresAt: string; duplicate: boolean }> {
  validateLease(input);
  return db.$transaction(async (tx) => {
    const row = await loadRequest(tx, input.requestId);
    if (row.status === "cancelled") throw new CollaborationContractError("request_cancelled", "请求已取消");
    const attemptRow = row.attempts.find((attempt) => attempt.id === input.attemptId);
    if (!attemptRow) throw new CollaborationStoreError("collaboration_attempt_not_found", "尝试不存在");
    if (attemptRow.status !== "active") throw new CollaborationStoreError("collaboration_attempt_not_found", "尝试不在可续租状态");
    const commandKey = collaborationDigest("command", input.commandId);
    const workerDigest = collaborationDigest("worker", input.workerId);
    const now = new Date();
    const existingReceipt = row.receipts.find((receipt) => receipt.commandIdDigest === commandKey);
    if (existingReceipt) {
      if (existingReceipt.kind !== "renew_lease" || existingReceipt.attemptId !== input.attemptId) {
        throw new CollaborationStoreError("collaboration_command_conflict", "同一命令携带了不同续租载荷");
      }
      return {
        attemptId: input.attemptId,
        leaseGeneration: attemptRow.leaseGeneration,
        leaseExpiresAt: (attemptRow.leaseExpiresAt ?? attemptRow.updatedAt).toISOString(),
        duplicate: true,
      };
    }
    if (attemptRow.leaseOwnerDigest !== workerDigest) {
      throw new CollaborationStoreError("collaboration_lease_owner_mismatch", "只有当前租约持有者可以续租");
    }
    if (!attemptRow.leaseExpiresAt || attemptRow.leaseExpiresAt.getTime() <= now.getTime()) {
      throw new CollaborationStoreError("collaboration_lease_expired", "租约已过期");
    }
    if (attemptRow.leaseGeneration !== input.expectedLeaseGeneration) {
      throw new CollaborationStoreError("collaboration_lease_conflict", "租约代次已变化");
    }
    const leaseExpiresAt = new Date(now.getTime() + input.leaseDurationMs);
    const updated = await tx.collaborationAttemptRecord.updateMany({
      where: { id: input.attemptId, requestId: row.id, status: "active", leaseGeneration: input.expectedLeaseGeneration, leaseOwnerDigest: workerDigest },
      data: {
        leaseGeneration: input.expectedLeaseGeneration + 1,
        leaseExpiresAt,
        lastHeartbeatAt: now,
        updatedAt: now,
      },
    });
    if (updated.count !== 1) throw new CollaborationStoreError("collaboration_lease_conflict", "租约已被其他执行者更新");
    await tx.collaborationCommandReceiptRecord.create({
      data: {
        id: collaborationDigest("receipt", `${row.id} ${commandKey}`),
        requestId: row.id,
        commandIdDigest: commandKey,
        kind: "renew_lease",
        fingerprint: sha256({ attemptId: input.attemptId, workerDigest, leaseGeneration: input.expectedLeaseGeneration, leaseDurationMs: input.leaseDurationMs }),
        attemptId: input.attemptId,
      },
    });
    await tx.outboxMessage.create({
      data: outboxData({
        id: `collaboration:attempt:${input.attemptId}:renewed:${collaborationDigest("renew", input.commandId)}`,
        topic: "collaboration.attempt.lease_renewed",
        aggregateType: "collaboration_attempt",
        aggregateId: input.attemptId,
        payload: { requestId: row.id, attemptId: input.attemptId, leaseGeneration: input.expectedLeaseGeneration + 1, leaseExpiresAt: leaseExpiresAt.toISOString() },
        now,
      }),
    });
    return { attemptId: input.attemptId, leaseGeneration: input.expectedLeaseGeneration + 1, leaseExpiresAt: leaseExpiresAt.toISOString(), duplicate: false };
  });
}

export async function readCollaborationRequestScope(
  requestId: string,
  db: PrismaClient = prisma,
): Promise<{ projectDigest: string; projectRef: string | null; taskDigest: string; status: string; revision: number } | null> {
  return db.collaborationRequestRecord.findUnique({
    where: { id: requestId },
    select: { projectDigest: true, projectRef: true, taskDigest: true, status: true, revision: true },
  });
}

export interface DecideCollaborationRequestRecordInput {
  requestId: string;
  decision: "accepted" | "rework" | "needs_input";
  reason: string;
  actorUserId: string;
  expectedRevision: number;
}

export async function decideCollaborationRequestRecord(
  input: DecideCollaborationRequestRecordInput,
  db: PrismaClient = prisma,
): Promise<{ requestId: string; status: string; revision: number }> {
  if (input.decision !== "accepted" && input.decision !== "rework" && input.decision !== "needs_input") {
    throw new CollaborationStoreError("collaboration_command_conflict", "请求决定无效");
  }
  if (!Number.isInteger(input.expectedRevision) || input.expectedRevision < 1) {
    throw new CollaborationStoreError("collaboration_concurrent_update", "请求修订号无效");
  }
  return db.$transaction(async (tx) => {
    const row = await loadRequest(tx, input.requestId);
    if (row.status === "cancelled") throw new CollaborationContractError("request_cancelled", "请求已取消");
    if (row.revision !== input.expectedRevision) {
      throw new CollaborationStoreError("collaboration_concurrent_update", "请求已被其他命令更新");
    }
    const now = new Date();
    const updated = await tx.collaborationRequestRecord.updateMany({
      where: { id: row.id, revision: input.expectedRevision },
      data: {
        status: input.decision,
        decision: input.decision,
        decisionReason: input.reason,
        decidedByDigest: collaborationDigest("actor", input.actorUserId),
        decidedAt: now,
        revision: input.expectedRevision + 1,
        updatedAt: now,
      },
    });
    if (updated.count !== 1) throw new CollaborationStoreError("collaboration_concurrent_update", "请求已被其他决定更新");
    await tx.outboxMessage.create({
      data: outboxData({
        id: `collaboration:request:${row.id}:decided:${input.expectedRevision}`,
        topic: "collaboration.request.decided",
        aggregateType: "collaboration_request",
        aggregateId: row.id,
        payload: { requestId: row.id, decision: input.decision, reason: input.reason },
        now,
      }),
    });
    return { requestId: row.id, status: input.decision, revision: input.expectedRevision + 1 };
  });
}
