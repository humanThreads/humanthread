import type { Prisma } from "@prisma/client";
import {
  assertCanWriteProject,
  cancelCollaborationRequestRecord,
  claimCollaborationAttemptRecord,
  collaborationDigest,
  createCollaborationRequestRecord,
  prisma,
  readCollaborationRequestScope,
  recordCollaborationResultRecord,
  renewCollaborationAttemptLeaseRecord,
  startCollaborationAttemptRecord,
} from "@humanthread/db";
import type { CollaborationExecutionTarget } from "@humanthread/orchestration-core";

export type CollaborationCommandErrorCode =
  | "collaboration_forbidden"
  | "collaboration_task_not_found"
  | "collaboration_task_cancelled"
  | "collaboration_request_not_found"
  | "collaboration_request_scope_mismatch"
  | "collaboration_capability_not_configured"
  | "collaboration_invalid_request";

export class CollaborationCommandError extends Error {
  readonly code: CollaborationCommandErrorCode;

  constructor(code: CollaborationCommandErrorCode, message: string) {
    super(`${code}: ${message}`);
    this.name = "CollaborationCommandError";
    this.code = code;
  }
}

export interface CollaborationCommandDependencies {
  authorize(input: { userId: string; projectId: string }): Promise<boolean>;
  readTask(input: { taskId: string; projectId: string }): Promise<{ statusCategory: string; version: number } | null>;
  readRequestScope(input: { requestId: string }): Promise<{ projectDigest: string; taskDigest: string; status: string; revision: number } | null>;
  createRequest(input: {
    projectId: string; taskId: string; createdByUserId: string; commandId: string;
    questionSnapshot: Prisma.InputJsonValue; expectedArtifact?: Prisma.InputJsonValue;
    budgetVersion?: number; budgetLimitMicroUsd?: number;
  }): Promise<{ requestId: string; created: boolean; status: string; revision: number }>;
  startAttempt(input: {
    requestId: string; commandId: string; actorUserId: string; capabilityVersionId: string;
    authorizedCapabilityVersionId: string; executionTarget: CollaborationExecutionTarget;
    mode?: "parallel" | "retry"; budgetReservationMicroUsd?: number;
    inputSnapshot?: Prisma.InputJsonValue; modelPolicySnapshot?: Prisma.InputJsonValue;
    resourceRequirements?: Prisma.InputJsonValue; inputArtifactVersions?: Prisma.InputJsonValue;
  }): Promise<{ requestId: string; attemptId: string; attemptNo: number; leaseGeneration: number; revision: number; created: boolean }>;
  claimAttempt(input: {
    requestId: string; attemptId: string; commandId: string; workerId: string;
    expectedLeaseGeneration: number; leaseDurationMs: number;
  }): Promise<{ attemptId: string; leaseGeneration: number; leaseExpiresAt: string; duplicate: boolean }>;
  renewLease(input: {
    requestId: string; attemptId: string; commandId: string; workerId: string;
    expectedLeaseGeneration: number; leaseDurationMs: number;
  }): Promise<{ attemptId: string; leaseGeneration: number; leaseExpiresAt: string; duplicate: boolean }>;
  recordResult(input: {
    requestId: string; attemptId: string; leaseGeneration: number; capabilityVersionId: string;
    authorizedCapabilityVersionId: string; artifactVersion: string; fingerprint: string;
    status?: "succeeded" | "failed"; budgetSpentMicroUsd?: number;
  }): Promise<{ requestId: string; attemptId: string; duplicate: boolean; taskEffect: "none"; revision: number }>;
  cancelRequest(input: { requestId: string; commandId: string; reason: string }): Promise<{ requestId: string; cancelled: boolean; revision: number }>;
  resolveCapability(input: { projectId: string; capabilityVersionId: string }): Promise<{ authorizedCapabilityVersionId: string } | null>;
}

export interface CreateCollaborationRequestCommandInput {
  actorUserId: string;
  projectId: string;
  taskId: string;
  commandId: string;
  questionSnapshot: Prisma.InputJsonValue;
  expectedArtifact?: Prisma.InputJsonValue;
  budgetVersion?: number;
  budgetLimitMicroUsd?: number;
}

export interface StartCollaborationAttemptCommandInput {
  actorUserId: string;
  projectId: string;
  taskId: string;
  requestId: string;
  commandId: string;
  capabilityVersionId: string;
  executionTarget: CollaborationExecutionTarget;
  mode?: "parallel" | "retry";
  budgetReservationMicroUsd?: number;
  inputSnapshot?: Prisma.InputJsonValue;
  modelPolicySnapshot?: Prisma.InputJsonValue;
  resourceRequirements?: Prisma.InputJsonValue;
  inputArtifactVersions?: Prisma.InputJsonValue;
}

export interface RecordCollaborationResultCommandInput {
  projectId: string;
  taskId: string;
  requestId: string;
  attemptId: string;
  leaseGeneration: number;
  capabilityVersionId: string;
  authorizedCapabilityVersionId: string;
  artifactVersion: string;
  fingerprint: string;
  status?: "succeeded" | "failed";
  budgetSpentMicroUsd?: number;
}

export interface CancelCollaborationRequestCommandInput {
  actorUserId: string;
  projectId: string;
  taskId: string;
  requestId: string;
  commandId: string;
  reason: string;
}

export interface ClaimCollaborationAttemptCommandInput {
  projectId: string;
  taskId: string;
  requestId: string;
  attemptId: string;
  commandId: string;
  workerId: string;
  expectedLeaseGeneration: number;
  leaseDurationMs: number;
}

export interface RenewCollaborationLeaseCommandInput {
  projectId: string;
  taskId: string;
  requestId: string;
  attemptId: string;
  commandId: string;
  workerId: string;
  expectedLeaseGeneration: number;
  leaseDurationMs: number;
}

const defaults: CollaborationCommandDependencies = {
  authorize: async ({ userId, projectId }) => {
    try {
      await assertCanWriteProject({ userId, projectId });
      return true;
    } catch {
      return false;
    }
  },
  readTask: async ({ taskId, projectId }) => prisma.task.findFirst({
    where: { id: taskId, projectId },
    select: { statusCategory: true, version: true },
  }),
  readRequestScope: ({ requestId }) => readCollaborationRequestScope(requestId),
  createRequest: (input) => createCollaborationRequestRecord(input),
  startAttempt: (input) => startCollaborationAttemptRecord(input),
  claimAttempt: (input) => claimCollaborationAttemptRecord(input),
  renewLease: (input) => renewCollaborationAttemptLeaseRecord(input),
  recordResult: (input) => recordCollaborationResultRecord(input),
  cancelRequest: (input) => cancelCollaborationRequestRecord(input),
  // 能力库在 HT100175 接入；此前没有真实授权来源时显式拒绝，不能默认放行。
  resolveCapability: async () => null,
};

function text(value: unknown, field: string): string {
  if (typeof value !== "string" || !value.trim()) throw new CollaborationCommandError("collaboration_invalid_request", `${field} 不能为空`);
  return value.trim();
}

async function requireTask(
  input: { projectId: string; taskId: string },
  deps: CollaborationCommandDependencies,
): Promise<{ statusCategory: string; version: number }> {
  const task = await deps.readTask({ projectId: input.projectId, taskId: input.taskId });
  if (!task) throw new CollaborationCommandError("collaboration_task_not_found", "任务不存在或不属于该项目");
  if (task.statusCategory === "cancelled" || task.statusCategory === "canceled") {
    throw new CollaborationCommandError("collaboration_task_cancelled", "已取消的任务不能发起协作");
  }
  return task;
}

async function requireScope(
  input: { projectId: string; taskId: string; requestId: string },
  deps: CollaborationCommandDependencies,
): Promise<{ projectDigest: string; taskDigest: string; status: string; revision: number }> {
  const scope = await deps.readRequestScope({ requestId: input.requestId });
  if (!scope) throw new CollaborationCommandError("collaboration_request_not_found", "协作请求不存在");
  if (scope.projectDigest !== collaborationDigest("project", input.projectId)
    || scope.taskDigest !== collaborationDigest("task", input.taskId)) {
    throw new CollaborationCommandError("collaboration_request_scope_mismatch", "协作请求不属于当前项目或任务");
  }
  return scope;
}

async function requireWrite(actorUserId: string, projectId: string, deps: CollaborationCommandDependencies): Promise<void> {
  if (!await deps.authorize({ userId: actorUserId, projectId })) {
    throw new CollaborationCommandError("collaboration_forbidden", "没有当前项目的协作写权限");
  }
}

export async function createCollaborationRequestCommand(
  input: CreateCollaborationRequestCommandInput,
  deps: CollaborationCommandDependencies = defaults,
): Promise<{ requestId: string; created: boolean; status: string; revision: number }> {
  const actorUserId = text(input.actorUserId, "actorUserId");
  const projectId = text(input.projectId, "projectId");
  const taskId = text(input.taskId, "taskId");
  const commandId = text(input.commandId, "commandId");
  if (!input.questionSnapshot || typeof input.questionSnapshot !== "object" || Array.isArray(input.questionSnapshot)) {
    throw new CollaborationCommandError("collaboration_invalid_request", "questionSnapshot 必须是对象");
  }
  await requireWrite(actorUserId, projectId, deps);
  await requireTask({ projectId, taskId }, deps);
  return deps.createRequest({
    projectId, taskId, createdByUserId: actorUserId, commandId, questionSnapshot: input.questionSnapshot,
    ...(input.expectedArtifact === undefined ? {} : { expectedArtifact: input.expectedArtifact }),
    ...(input.budgetVersion === undefined ? {} : { budgetVersion: input.budgetVersion }),
    ...(input.budgetLimitMicroUsd === undefined ? {} : { budgetLimitMicroUsd: input.budgetLimitMicroUsd }),
  });
}

export async function startCollaborationAttemptCommand(
  input: StartCollaborationAttemptCommandInput,
  deps: CollaborationCommandDependencies = defaults,
): Promise<{ requestId: string; attemptId: string; attemptNo: number; leaseGeneration: number; revision: number; created: boolean }> {
  const actorUserId = text(input.actorUserId, "actorUserId");
  const projectId = text(input.projectId, "projectId");
  const taskId = text(input.taskId, "taskId");
  const requestId = text(input.requestId, "requestId");
  const commandId = text(input.commandId, "commandId");
  const capabilityVersionId = text(input.capabilityVersionId, "capabilityVersionId");
  await requireWrite(actorUserId, projectId, deps);
  await requireTask({ projectId, taskId }, deps);
  await requireScope({ projectId, taskId, requestId }, deps);
  const capability = await deps.resolveCapability({ projectId, capabilityVersionId });
  if (!capability) throw new CollaborationCommandError("collaboration_capability_not_configured", "能力版本未获项目授权或能力库未配置");
  return deps.startAttempt({
    requestId, commandId, actorUserId, capabilityVersionId,
    authorizedCapabilityVersionId: capability.authorizedCapabilityVersionId,
    executionTarget: input.executionTarget,
    ...(input.mode === undefined ? {} : { mode: input.mode }),
    ...(input.budgetReservationMicroUsd === undefined ? {} : { budgetReservationMicroUsd: input.budgetReservationMicroUsd }),
    ...(input.inputSnapshot === undefined ? {} : { inputSnapshot: input.inputSnapshot }),
    ...(input.modelPolicySnapshot === undefined ? {} : { modelPolicySnapshot: input.modelPolicySnapshot }),
    ...(input.resourceRequirements === undefined ? {} : { resourceRequirements: input.resourceRequirements }),
    ...(input.inputArtifactVersions === undefined ? {} : { inputArtifactVersions: input.inputArtifactVersions }),
  });
}

export async function recordCollaborationResultCommand(
  input: RecordCollaborationResultCommandInput,
  deps: CollaborationCommandDependencies = defaults,
): Promise<{ requestId: string; attemptId: string; duplicate: boolean; taskEffect: "none"; revision: number }> {
  const projectId = text(input.projectId, "projectId");
  const taskId = text(input.taskId, "taskId");
  const requestId = text(input.requestId, "requestId");
  const attemptId = text(input.attemptId, "attemptId");
  await requireScope({ projectId, taskId, requestId }, deps);
  await requireTask({ projectId, taskId }, deps);
  const artifactVersion = input.status === "failed" ? (input.artifactVersion ?? "").trim() : text(input.artifactVersion, "artifactVersion");
  return deps.recordResult({
    requestId, attemptId, leaseGeneration: input.leaseGeneration,
    capabilityVersionId: text(input.capabilityVersionId, "capabilityVersionId"),
    authorizedCapabilityVersionId: text(input.authorizedCapabilityVersionId, "authorizedCapabilityVersionId"),
    artifactVersion,
    fingerprint: text(input.fingerprint, "fingerprint"),
    ...(input.status === undefined ? {} : { status: input.status }),
    ...(input.budgetSpentMicroUsd === undefined ? {} : { budgetSpentMicroUsd: input.budgetSpentMicroUsd }),
  });
}

export async function cancelCollaborationRequestCommand(
  input: CancelCollaborationRequestCommandInput,
  deps: CollaborationCommandDependencies = defaults,
): Promise<{ requestId: string; cancelled: boolean; revision: number }> {
  const actorUserId = text(input.actorUserId, "actorUserId");
  const projectId = text(input.projectId, "projectId");
  const taskId = text(input.taskId, "taskId");
  const requestId = text(input.requestId, "requestId");
  const commandId = text(input.commandId, "commandId");
  const reason = text(input.reason, "reason");
  await requireWrite(actorUserId, projectId, deps);
  await requireScope({ projectId, taskId, requestId }, deps);
  return deps.cancelRequest({ requestId, commandId, reason });
}

export async function claimCollaborationAttemptCommand(
  input: ClaimCollaborationAttemptCommandInput,
  deps: CollaborationCommandDependencies = defaults,
): Promise<{ attemptId: string; leaseGeneration: number; leaseExpiresAt: string; duplicate: boolean }> {
  const projectId = text(input.projectId, "projectId");
  const taskId = text(input.taskId, "taskId");
  const requestId = text(input.requestId, "requestId");
  await requireScope({ projectId, taskId, requestId }, deps);
  await requireTask({ projectId, taskId }, deps);
  return deps.claimAttempt({
    requestId, attemptId: text(input.attemptId, "attemptId"), commandId: text(input.commandId, "commandId"),
    workerId: text(input.workerId, "workerId"), expectedLeaseGeneration: input.expectedLeaseGeneration,
    leaseDurationMs: input.leaseDurationMs,
  });
}

export async function renewCollaborationLeaseCommand(
  input: RenewCollaborationLeaseCommandInput,
  deps: CollaborationCommandDependencies = defaults,
): Promise<{ attemptId: string; leaseGeneration: number; leaseExpiresAt: string; duplicate: boolean }> {
  const projectId = text(input.projectId, "projectId");
  const taskId = text(input.taskId, "taskId");
  const requestId = text(input.requestId, "requestId");
  await requireScope({ projectId, taskId, requestId }, deps);
  await requireTask({ projectId, taskId }, deps);
  return deps.renewLease({
    requestId, attemptId: text(input.attemptId, "attemptId"), commandId: text(input.commandId, "commandId"),
    workerId: text(input.workerId, "workerId"), expectedLeaseGeneration: input.expectedLeaseGeneration,
    leaseDurationMs: input.leaseDurationMs,
  });
}
