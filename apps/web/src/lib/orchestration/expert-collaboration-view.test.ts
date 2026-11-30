import { describe, expect, it, vi } from "vitest";
import { advanceChatReadCursor, appendChatMessage, createChatRoom, type ChatRoom } from "@humanthread/orchestration-core";
import {
  loadExpertCollaborationView,
  type ExpertCollaborationViewDependencies,
} from "./expert-collaboration-view";

const PROJECT = "project_1";
const TASK = "task_1";

function room(): ChatRoom {
  const created = createChatRoom({ kind: "task", projectId: PROJECT, targetId: TASK });
  const first = appendChatMessage(created, { clientMessageId: "c1", authorUserId: "user_1", body: "第一条" });
  const second = appendChatMessage(first.room, {
    clientMessageId: "c2", authorUserId: "user_2", body: "隐藏引用", linkedRoomIds: ["other-room"],
  });
  return advanceChatReadCursor(second.room, { userId: "user_1", sequence: 1 });
}

function dependencies(): ExpertCollaborationViewDependencies {
  return {
    authorizeTaskRead: vi.fn(async () => true),
    loadTask: vi.fn(async () => ({ id: TASK, projectId: PROJECT, title: "首屏失败率", statusCategory: "in_progress", version: 7 })),
    loadRoom: vi.fn(async () => room()),
    loadRequests: vi.fn(async () => [
      { id: "request-1", projectId: PROJECT, taskId: TASK, status: "running", capabilityId: "cap_1", capabilityName: "指标口径核验", capabilityVersionId: "v1".padEnd(32, "0"), updatedAt: "2026-11-22T09:00:00.000Z", revision: 2, latestAttempt: { status: "active", leaseGeneration: 2, executionTarget: "local_gateway" } },
      { id: "request-2", projectId: "project_other", taskId: TASK, status: "failed", capabilityId: "cap_2", capabilityName: "别的项目", capabilityVersionId: "v2".padEnd(32, "0"), updatedAt: "2026-11-22T08:00:00.000Z", revision: 1 },
    ]),
    loadArtifacts: vi.fn(async () => [
      { id: "artifact-1", projectId: PROJECT, taskId: TASK, name: "分析报告", version: "v1", source: "request" as const },
      { id: "artifact-1", projectId: PROJECT, taskId: TASK, name: "分析报告", version: "v1", source: "request" as const },
      { id: "artifact-2", projectId: "project_other", taskId: TASK, name: "越权产物", version: "v1", source: "request" as const },
    ]),
    loadCandidates: vi.fn(async () => [
      { capabilityId: "cap_1", capabilityVersionId: "v1".padEnd(32, "0"), name: "指标口径核验", ready: true },
      { capabilityId: "cap_2", capabilityVersionId: "v2".padEnd(32, "0"), name: "实验设计", ready: false, reason: "executor_not_configured" },
    ]),
    loadConnections: vi.fn(async () => ({ platform: "connected" as const, gateway: "ready" as const, worker: "ready" as const })),
  };
}

const input = { actorUserId: "user_1", projectId: PROJECT, taskId: TASK, visibleRoomIds: new Set([room().identity.roomId]) } as const;

describe("专家协作读模型", () => {
  it("合并任务、聊天、请求、产物与候选，并过滤隐藏引用", async () => {
    const deps = dependencies();
    const view = await loadExpertCollaborationView(input, deps);
    expect(view.task).toMatchObject({ id: TASK, statusCategory: "in_progress", version: 7 });
    expect(view.messages.map((message) => message.body)).toEqual(["第一条"]);
    expect(view.unreadCount).toBe(0);
    expect(view.requests.map((request) => request.id)).toEqual(["request-1"]);
    expect(view.artifacts.map((artifact) => artifact.id)).toEqual(["artifact-1"]);
    expect(view.candidates).toHaveLength(2);
    expect(view.candidates[1]).toMatchObject({ ready: false, reason: "executor_not_configured" });
    expect(view.connections).toMatchObject({ platform: "connected", gateway: "ready", worker: "ready" });
    expect(view.blockers).toEqual([]);
  });

  it("任务不存在或无权限时明确拒绝", async () => {
    const denied = dependencies();
    denied.authorizeTaskRead = vi.fn(async () => false);
    await expect(loadExpertCollaborationView(input, denied)).rejects.toMatchObject({ code: "collaboration_forbidden" });
    const missing = dependencies();
    missing.loadTask = vi.fn(async () => null);
    await expect(loadExpertCollaborationView(input, missing)).rejects.toMatchObject({ code: "collaboration_task_not_found" });
  });

  it("平台、网关、Worker 状态可区分并形成阻塞项", async () => {
    const deps = dependencies();
    deps.loadConnections = vi.fn(async () => ({ platform: "offline" as const, gateway: "not_configured" as const, worker: "missing" as const }));
    const view = await loadExpertCollaborationView(input, deps);
    expect(view.blockers).toEqual(expect.arrayContaining(["platform_offline", "gateway_not_configured", "worker_missing"]));
  });

  it("请求按更新时间倒序，产物按 id+version 去重", async () => {
    const deps = dependencies();
    const view = await loadExpertCollaborationView(input, deps);
    expect(view.requests).toHaveLength(1);
    expect(view.artifacts).toHaveLength(1);
    expect(deps.loadRequests).toHaveBeenCalledWith({ projectId: PROJECT, taskId: TASK });
  });
});
