import {
  assertCanWriteProject,
  createCollaborationRequestRecord,
  decideCollaborationRequestRecord,
  startCollaborationAttemptRecord,
} from "@humanthread/db";
import { resolveCapabilityReadiness } from "./capability-readiness";

export type ExpertCollaborationActionErrorCode =
  | "expert_invite_forbidden"
  | "expert_invite_not_ready"
  | "expert_invite_invalid";

export class ExpertCollaborationActionError extends Error {
  readonly code: ExpertCollaborationActionErrorCode;
  readonly reason?: string;

  constructor(code: ExpertCollaborationActionErrorCode, message: string, reason?: string) {
    super(`${code}: ${message}`);
    this.name = "ExpertCollaborationActionError";
    this.code = code;
    if (reason) this.reason = reason;
  }
}

export interface ExpertCollaborationActionDependencies {
  authorizeTaskWrite(input: { userId: string; projectId: string }): Promise<boolean>;
  checkCapability(input: {
    actorUserId: string; projectId: string; capabilityId: string; capabilityVersionId: string;
  }): Promise<{ ready: boolean; reason?: string }>;
  createRequest(input: {
    projectId: string; taskId: string; createdByUserId: string; commandId: string;
    questionSnapshot: { objective: string; capabilityId: string; capabilityVersionId: string; source: "task_chat_invite" };
  }): Promise<{ requestId: string; created: boolean }>;
  startAttempt(input: {
    requestId: string; commandId: string; actorUserId: string; capabilityVersionId: string;
    authorizedCapabilityVersionId: string; executionTarget: "local_gateway";
  }): Promise<{ requestId: string; attemptId: string }>;
  decideRequest(input: {
    requestId: string; decision: "accepted" | "rework" | "needs_input"; reason: string;
    actorUserId: string; expectedRevision: number;
  }): Promise<{ requestId: string; status: string; revision: number }>;
}

const defaults: ExpertCollaborationActionDependencies = {
  authorizeTaskWrite: async ({ userId, projectId }) => {
    try {
      await assertCanWriteProject({ userId, projectId });
      return true;
    } catch {
      return false;
    }
  },
  checkCapability: async ({ actorUserId, projectId, capabilityId, capabilityVersionId }) => {
    try {
      const version = await import("@humanthread/db").then(({ prisma }) => prisma.expertCapabilityVersionRecord.findUnique({
        where: { id: capabilityVersionId }, select: { version: true },
      }));
      if (!version) return { ready: false, reason: "capability_version_not_found" };
      const result = await resolveCapabilityReadiness({
        actorUserId, projectId, capabilityId, capabilityVersionId, version: version.version,
      });
      return { ready: result.ready, ...(result.ready ? {} : { reason: result.reason }) };
    } catch {
      return { ready: false, reason: "capability_readiness_error" };
    }
  },
  createRequest: async (input) => {
    const result = await createCollaborationRequestRecord({
      projectId: input.projectId, taskId: input.taskId, createdByUserId: input.createdByUserId,
      commandId: input.commandId, questionSnapshot: input.questionSnapshot,
    });
    return { requestId: result.requestId, created: result.created };
  },
  startAttempt: async (input) => {
    const result = await startCollaborationAttemptRecord({
      requestId: input.requestId, commandId: input.commandId, actorUserId: input.actorUserId,
      capabilityVersionId: input.capabilityVersionId,
      authorizedCapabilityVersionId: input.authorizedCapabilityVersionId,
      executionTarget: input.executionTarget,
    });
    return { requestId: result.requestId, attemptId: result.attemptId };
  },
  decideRequest: (input) => decideCollaborationRequestRecord(input),
};

function text(value: unknown, field: string, max = 191): string {
  if (typeof value !== "string" || !value.trim() || value.trim().length > max) {
    throw new ExpertCollaborationActionError("expert_invite_invalid", `${field} 无效`);
  }
  return value.trim();
}

export interface InviteExpertToTaskInput {
  actorUserId: string;
  projectId: string;
  taskId: string;
  capabilityId: string;
  capabilityVersionId: string;
  objective: string;
  clientCommandId: string;
}

export async function inviteExpertToTask(
  input: InviteExpertToTaskInput,
  deps: ExpertCollaborationActionDependencies = defaults,
): Promise<{ requestId: string; attemptId: string }> {
  const actorUserId = text(input.actorUserId, "actorUserId", 64);
  const projectId = text(input.projectId, "projectId", 64);
  const taskId = text(input.taskId, "taskId", 96);
  const capabilityId = text(input.capabilityId, "capabilityId", 32);
  const capabilityVersionId = text(input.capabilityVersionId, "capabilityVersionId", 32);
  const objective = text(input.objective, "objective", 8_000);
  const clientCommandId = text(input.clientCommandId, "clientCommandId", 128);
  if (!await deps.authorizeTaskWrite({ userId: actorUserId, projectId })) {
    throw new ExpertCollaborationActionError("expert_invite_forbidden", "没有当前任务的写权限");
  }
  const capability = await deps.checkCapability({ actorUserId, projectId, capabilityId, capabilityVersionId });
  if (!capability.ready) {
    throw new ExpertCollaborationActionError("expert_invite_not_ready", "能力未就绪，不能邀请", capability.reason);
  }
  const request = await deps.createRequest({
    projectId, taskId, createdByUserId: actorUserId, commandId: `${clientCommandId}:request`,
    questionSnapshot: { objective, capabilityId, capabilityVersionId, source: "task_chat_invite" },
  });
  const attempt = await deps.startAttempt({
    requestId: request.requestId, commandId: `${clientCommandId}:attempt`, actorUserId,
    capabilityVersionId, authorizedCapabilityVersionId: capabilityVersionId,
    executionTarget: "local_gateway",
  });
  return { requestId: attempt.requestId, attemptId: attempt.attemptId };
}

export interface DecideExpertRequestInput {
  actorUserId: string;
  projectId: string;
  taskId: string;
  requestId: string;
  decision: "accepted" | "rework" | "needs_input";
  reason: string;
  expectedRevision: number;
}

export async function decideExpertRequest(
  input: DecideExpertRequestInput,
  deps: ExpertCollaborationActionDependencies = defaults,
): Promise<{ requestId: string; status: string; revision: number }> {
  const actorUserId = text(input.actorUserId, "actorUserId", 64);
  const projectId = text(input.projectId, "projectId", 64);
  const requestId = text(input.requestId, "requestId", 32);
  if (input.decision !== "accepted" && input.decision !== "rework" && input.decision !== "needs_input") {
    throw new ExpertCollaborationActionError("expert_invite_invalid", "请求决定无效");
  }
  if (!Number.isInteger(input.expectedRevision) || input.expectedRevision < 1) {
    throw new ExpertCollaborationActionError("expert_invite_invalid", "请求修订号无效");
  }
  const reason = text(input.reason, "reason", 2_000);
  if (!await deps.authorizeTaskWrite({ userId: actorUserId, projectId })) {
    throw new ExpertCollaborationActionError("expert_invite_forbidden", "没有当前任务的写权限");
  }
  return deps.decideRequest({ requestId, decision: input.decision, reason, actorUserId, expectedRevision: input.expectedRevision });
}
