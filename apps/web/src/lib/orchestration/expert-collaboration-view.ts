import {
  assertCanReadProject,
  collaborationDigest,
  ensureChatRoomRecord,
  prisma,
  readChatRoomRecord,
} from "@humanthread/db";
import {
  countUnreadChatMessages,
  filterVisibleChatMessages,
  type ChatMessage,
} from "@humanthread/orchestration-core";
import { resolveCapabilityReadiness } from "./capability-readiness";

export type ExpertCollaborationViewErrorCode =
  | "collaboration_forbidden"
  | "collaboration_task_not_found"
  | "collaboration_room_not_found";

export class ExpertCollaborationViewError extends Error {
  readonly code: ExpertCollaborationViewErrorCode;

  constructor(code: ExpertCollaborationViewErrorCode, message: string) {
    super(`${code}: ${message}`);
    this.name = "ExpertCollaborationViewError";
    this.code = code;
  }
}

export interface ExpertCollaborationTaskView {
  id: string;
  projectId: string;
  title: string;
  statusCategory: string;
  version: number;
}

export interface CollaborationRequestView {
  id: string;
  projectId: string;
  taskId: string;
  status: string;
  capabilityId: string;
  capabilityName: string;
  capabilityVersionId: string;
  updatedAt: string;
  revision: number;
  latestAttempt?: { status: string; leaseGeneration: number; executionTarget: string };
}

export interface CollaborationArtifactView {
  id: string;
  projectId: string;
  taskId: string;
  name: string;
  version: string;
  source: "request" | "task";
}

export interface CollaborationCandidateView {
  capabilityId: string;
  capabilityVersionId: string;
  name: string;
  ready: boolean;
  reason?: string;
}

export interface CollaborationConnections {
  platform: "connected" | "offline";
  gateway: "ready" | "not_configured";
  worker: "ready" | "missing";
}

export interface ExpertCollaborationViewDependencies {
  authorizeTaskRead(input: { userId: string; projectId: string; taskId: string }): Promise<boolean>;
  loadTask(input: { projectId: string; taskId: string }): Promise<ExpertCollaborationTaskView | null>;
  loadRoom(input: { projectId: string; taskId: string }): Promise<import("@humanthread/orchestration-core").ChatRoom | null>;
  loadRequests(input: { projectId: string; taskId: string }): Promise<CollaborationRequestView[]>;
  loadArtifacts(input: { projectId: string; taskId: string }): Promise<CollaborationArtifactView[]>;
  loadCandidates(input: { projectId: string; actorUserId: string }): Promise<CollaborationCandidateView[]>;
  loadConnections(input: { projectId: string }): Promise<CollaborationConnections>;
}

const defaults: ExpertCollaborationViewDependencies = {
  authorizeTaskRead: async ({ userId, projectId }) => {
    try {
      await assertCanReadProject({ userId, projectId });
      return true;
    } catch {
      return false;
    }
  },
  loadTask: async ({ projectId, taskId }) => {
    const task = await prisma.task.findFirst({
      where: { id: taskId, projectId },
      select: { id: true, projectId: true, title: true, statusCategory: true, version: true },
    });
    return task?.projectId ? task as ExpertCollaborationTaskView : null;
  },
  loadRoom: async ({ projectId, taskId }) => {
    const ensured = await ensureChatRoomRecord({ kind: "task", projectId, targetId: taskId });
    return readChatRoomRecord({ roomId: ensured.roomId });
  },
  loadRequests: async ({ projectId, taskId }) => {
    const rows = await prisma.collaborationRequestRecord.findMany({
      where: { projectDigest: collaborationDigest("project", projectId), taskDigest: collaborationDigest("task", taskId) },
      include: { attempts: { orderBy: { attemptNo: "desc" }, take: 1 } },
      orderBy: { updatedAt: "desc" },
    });
    return rows.map((row) => {
      const attempt = row.attempts[0];
      return {
        id: row.id,
        projectId,
        taskId,
        status: row.status,
        capabilityId: "",
        capabilityName: "专家能力",
        capabilityVersionId: attempt?.capabilityVersionDigest ?? "",
        updatedAt: row.updatedAt.toISOString(),
        revision: row.revision,
        ...(attempt ? { latestAttempt: { status: attempt.status, leaseGeneration: attempt.leaseGeneration, executionTarget: attempt.executionTarget } } : {}),
      };
    });
  },
  loadArtifacts: async ({ projectId, taskId }) => {
    const rows = await prisma.collaborationAttemptRecord.findMany({
      where: {
        request: { projectDigest: collaborationDigest("project", projectId), taskDigest: collaborationDigest("task", taskId) },
        artifactVersion: { not: null },
      },
      orderBy: { finishedAt: "desc" },
      take: 100,
    });
    return rows.map((row) => ({
      id: row.id, projectId, taskId, name: "专家产物", version: row.artifactVersion ?? "",
      source: "request" as const,
    })).filter((artifact) => artifact.version.length > 0);
  },
  loadCandidates: async ({ projectId, actorUserId }) => {
    const grants = await prisma.projectCapabilityGrantRecord.findMany({
      where: { projectDigest: collaborationDigest("project", projectId), status: "active" },
      take: 100,
    });
    const candidates: CollaborationCandidateView[] = [];
    for (const grant of grants) {
      const version = await prisma.expertCapabilityVersionRecord.findUnique({
        where: { id: grant.capabilityVersionId },
        select: { version: true, capability: { select: { name: true } } },
      });
      if (!version) continue;
      try {
        const readiness = await resolveCapabilityReadiness({
          actorUserId, projectId, capabilityId: grant.capabilityId,
          capabilityVersionId: grant.capabilityVersionId, version: version.version,
        });
        candidates.push({
          capabilityId: grant.capabilityId, capabilityVersionId: grant.capabilityVersionId,
          name: version.capability.name, ready: readiness.ready,
          ...(readiness.ready ? {} : { reason: readiness.reason }),
        });
      } catch {
        candidates.push({
          capabilityId: grant.capabilityId, capabilityVersionId: grant.capabilityVersionId,
          name: version.capability.name, ready: false, reason: "readiness_unavailable",
        });
      }
    }
    return candidates;
  },
  loadConnections: async ({ projectId }) => {
    const cutoff = new Date(Date.now() - 10 * 60_000);
    const [binding, worker] = await Promise.all([
      prisma.gatewayProjectBinding.findFirst({ where: { projectDigest: collaborationDigest("project", projectId), status: "active" }, select: { id: true } }),
      prisma.agentWorker.findFirst({ where: { status: "active", lastHeartbeatAt: { gt: cutoff } }, select: { id: true } }),
    ]);
    return { platform: "connected", gateway: binding ? "ready" : "not_configured", worker: worker ? "ready" : "missing" };
  },
};

export interface LoadExpertCollaborationViewInput {
  actorUserId: string;
  projectId: string;
  taskId: string;
  visibleRoomIds: ReadonlySet<string>;
}

export interface ExpertCollaborationView {
  task: ExpertCollaborationTaskView;
  roomId: string;
  messages: ChatMessage[];
  unreadCount: number;
  requests: CollaborationRequestView[];
  artifacts: CollaborationArtifactView[];
  candidates: CollaborationCandidateView[];
  connections: CollaborationConnections;
  blockers: string[];
}

export async function loadExpertCollaborationView(
  input: LoadExpertCollaborationViewInput,
  deps: ExpertCollaborationViewDependencies = defaults,
): Promise<ExpertCollaborationView> {
  if (!await deps.authorizeTaskRead({ userId: input.actorUserId, projectId: input.projectId, taskId: input.taskId })) {
    throw new ExpertCollaborationViewError("collaboration_forbidden", "没有当前任务的读取权限");
  }
  const task = await deps.loadTask({ projectId: input.projectId, taskId: input.taskId });
  if (!task) throw new ExpertCollaborationViewError("collaboration_task_not_found", "任务不存在或不属于该项目");
  const room = await deps.loadRoom({ projectId: input.projectId, taskId: input.taskId });
  if (!room) throw new ExpertCollaborationViewError("collaboration_room_not_found", "任务聊天室不可用");
  const [requests, artifacts, candidates, connections] = await Promise.all([
    deps.loadRequests({ projectId: input.projectId, taskId: input.taskId }),
    deps.loadArtifacts({ projectId: input.projectId, taskId: input.taskId }),
    deps.loadCandidates({ projectId: input.projectId, actorUserId: input.actorUserId }),
    deps.loadConnections({ projectId: input.projectId }),
  ]);
  const visibleRequests = requests
    .filter((request) => request.projectId === input.projectId && request.taskId === input.taskId)
    .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt));
  const visibleArtifacts = [...new Map(artifacts
    .filter((artifact) => artifact.projectId === input.projectId && artifact.taskId === input.taskId)
    .map((artifact) => [`${artifact.id}\0${artifact.version}`, artifact])).values()];
  const blockers: string[] = [];
  if (connections.platform !== "connected") blockers.push("platform_offline");
  if (connections.gateway !== "ready") blockers.push("gateway_not_configured");
  if (connections.worker !== "ready") blockers.push("worker_missing");
  for (const request of visibleRequests) {
    if (request.status === "failed") blockers.push(`request_failed:${request.id}`);
  }
  return {
    task,
    roomId: room.identity.roomId,
    messages: filterVisibleChatMessages(room, input.visibleRoomIds),
    unreadCount: countUnreadChatMessages(room, { userId: input.actorUserId, visibleRoomIds: input.visibleRoomIds }),
    requests: visibleRequests,
    artifacts: visibleArtifacts,
    candidates,
    connections,
    blockers,
  };
}
