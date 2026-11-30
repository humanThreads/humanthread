import { describe, expect, it, vi } from "vitest";
import { collaborationDigest } from "@humanthread/db";
import {
  cancelCollaborationRequestCommand,
  claimCollaborationAttemptCommand,
  createCollaborationRequestCommand,
  recordCollaborationResultCommand,
  renewCollaborationLeaseCommand,
  startCollaborationAttemptCommand,
  type CollaborationCommandDependencies,
} from "./collaboration-commands";

const PROJECT = "project_1";
const TASK = "task_1";
const REQUEST = "a".repeat(32);
const ATTEMPT = "b".repeat(32);

function dependencies(): CollaborationCommandDependencies {
  return {
    authorize: vi.fn(async () => true),
    readTask: vi.fn(async () => ({ statusCategory: "in_progress", version: 7 })),
    readRequestScope: vi.fn(async () => ({
      projectDigest: collaborationDigest("project", PROJECT),
      taskDigest: collaborationDigest("task", TASK),
      status: "running",
      revision: 2,
    })),
    createRequest: vi.fn(async () => ({ requestId: REQUEST, created: true, status: "open", revision: 1 })),
    startAttempt: vi.fn(async () => ({ requestId: REQUEST, attemptId: ATTEMPT, attemptNo: 1, leaseGeneration: 1, revision: 2, created: true })),
    claimAttempt: vi.fn(async () => ({ attemptId: ATTEMPT, leaseGeneration: 2, leaseExpiresAt: "2026-11-22T09:01:00.000Z", duplicate: false })),
    renewLease: vi.fn(async () => ({ attemptId: ATTEMPT, leaseGeneration: 3, leaseExpiresAt: "2026-11-22T09:02:00.000Z", duplicate: false })),
    recordResult: vi.fn(async () => ({ requestId: REQUEST, attemptId: ATTEMPT, duplicate: false, taskEffect: "none" as const, revision: 3 })),
    cancelRequest: vi.fn(async () => ({ requestId: REQUEST, cancelled: true, revision: 3 })),
    resolveCapability: vi.fn(async () => ({ authorizedCapabilityVersionId: "cap-v1" })),
  };
}

const createInput = {
  actorUserId: "user_owner", projectId: PROJECT, taskId: TASK, commandId: "cmd-create",
  questionSnapshot: { title: "首屏失败率", body: "分析埋点" },
} as const;

describe("专家协作应用命令", () => {
  it("创建请求先校验项目写权限、任务存在与状态", async () => {
    const denied = dependencies();
    denied.authorize = vi.fn(async () => false);
    await expect(createCollaborationRequestCommand(createInput, denied)).rejects.toMatchObject({ code: "collaboration_forbidden" });
    expect(denied.createRequest).not.toHaveBeenCalled();

    const missing = dependencies();
    missing.readTask = vi.fn(async () => null);
    await expect(createCollaborationRequestCommand(createInput, missing)).rejects.toMatchObject({ code: "collaboration_task_not_found" });

    const cancelled = dependencies();
    cancelled.readTask = vi.fn(async () => ({ statusCategory: "cancelled", version: 1 }));
    await expect(createCollaborationRequestCommand(createInput, cancelled)).rejects.toMatchObject({ code: "collaboration_task_cancelled" });

    const ok = dependencies();
    await expect(createCollaborationRequestCommand(createInput, ok)).resolves.toMatchObject({ requestId: REQUEST, created: true });
    expect(ok.createRequest).toHaveBeenCalledWith(expect.objectContaining({ projectId: PROJECT, taskId: TASK, createdByUserId: "user_owner", commandId: "cmd-create" }));
  });

  it("开始尝试校验权限、请求归属和能力授权", async () => {
    const denied = dependencies();
    denied.authorize = vi.fn(async () => false);
    await expect(startCollaborationAttemptCommand({
      actorUserId: "user_expert", projectId: PROJECT, taskId: TASK, requestId: REQUEST, commandId: "cmd-start",
      capabilityVersionId: "cap-v1", executionTarget: "local_gateway",
    }, denied)).rejects.toMatchObject({ code: "collaboration_forbidden" });

    const mismatch = dependencies();
    mismatch.readRequestScope = vi.fn(async () => ({
      projectDigest: collaborationDigest("project", "project_other"), taskDigest: collaborationDigest("task", TASK), status: "running", revision: 2,
    }));
    await expect(startCollaborationAttemptCommand({
      actorUserId: "user_expert", projectId: PROJECT, taskId: TASK, requestId: REQUEST, commandId: "cmd-start",
      capabilityVersionId: "cap-v1", executionTarget: "local_gateway",
    }, mismatch)).rejects.toMatchObject({ code: "collaboration_request_scope_mismatch" });
    expect(mismatch.startAttempt).not.toHaveBeenCalled();

    const noCapability = dependencies();
    noCapability.resolveCapability = vi.fn(async () => null);
    await expect(startCollaborationAttemptCommand({
      actorUserId: "user_expert", projectId: PROJECT, taskId: TASK, requestId: REQUEST, commandId: "cmd-start",
      capabilityVersionId: "cap-v1", executionTarget: "local_gateway",
    }, noCapability)).rejects.toMatchObject({ code: "collaboration_capability_not_configured" });

    const ok = dependencies();
    await expect(startCollaborationAttemptCommand({
      actorUserId: "user_expert", projectId: PROJECT, taskId: TASK, requestId: REQUEST, commandId: "cmd-start",
      capabilityVersionId: "cap-v1", executionTarget: "local_gateway",
      inputSnapshot: { goal: "分析" }, modelPolicySnapshot: { siteId: "site-1" },
      resourceRequirements: { cpu: 2 }, inputArtifactVersions: [{ key: "spec", version: "v1" }],
    }, ok)).resolves.toMatchObject({ attemptId: ATTEMPT, created: true });
    expect(ok.startAttempt).toHaveBeenCalledWith(expect.objectContaining({
      authorizedCapabilityVersionId: "cap-v1", actorUserId: "user_expert",
      inputSnapshot: { goal: "分析" }, modelPolicySnapshot: { siteId: "site-1" },
      resourceRequirements: { cpu: 2 }, inputArtifactVersions: [{ key: "spec", version: "v1" }],
    }));
  });

  it("结果只记录尝试，不推进父任务", async () => {
    const deps = dependencies();
    const result = await recordCollaborationResultCommand({
      projectId: PROJECT, taskId: TASK, requestId: REQUEST, attemptId: ATTEMPT, leaseGeneration: 2,
      capabilityVersionId: "cap-v1", authorizedCapabilityVersionId: "cap-v1", artifactVersion: "artifact-v1", fingerprint: "sha-1",
    }, deps);
    expect(result).toMatchObject({ taskEffect: "none", duplicate: false });
    expect(deps.recordResult).toHaveBeenCalledWith(expect.objectContaining({ requestId: REQUEST, attemptId: ATTEMPT, leaseGeneration: 2 }));
    expect(deps.readTask).toHaveBeenCalledWith({ projectId: PROJECT, taskId: TASK });
    expect(deps.startAttempt).not.toHaveBeenCalled();
  });

  it("取消请求校验权限与请求归属", async () => {
    const denied = dependencies();
    denied.authorize = vi.fn(async () => false);
    await expect(cancelCollaborationRequestCommand({ actorUserId: "user_owner", projectId: PROJECT, taskId: TASK, requestId: REQUEST, commandId: "cmd-cancel", reason: "停止" }, denied))
      .rejects.toMatchObject({ code: "collaboration_forbidden" });
    const ok = dependencies();
    await expect(cancelCollaborationRequestCommand({ actorUserId: "user_owner", projectId: PROJECT, taskId: TASK, requestId: REQUEST, commandId: "cmd-cancel", reason: "停止" }, ok))
      .resolves.toMatchObject({ cancelled: true });
  });

  it("Worker 认领与续租只接受匹配的项目/任务范围", async () => {
    const ok = dependencies();
    await expect(claimCollaborationAttemptCommand({
      projectId: PROJECT, taskId: TASK, requestId: REQUEST, attemptId: ATTEMPT, commandId: "cmd-claim", workerId: "worker-1",
      expectedLeaseGeneration: 1, leaseDurationMs: 60_000,
    }, ok)).resolves.toMatchObject({ leaseGeneration: 2 });
    await expect(renewCollaborationLeaseCommand({
      projectId: PROJECT, taskId: TASK, requestId: REQUEST, attemptId: ATTEMPT, commandId: "cmd-renew", workerId: "worker-1",
      expectedLeaseGeneration: 2, leaseDurationMs: 60_000,
    }, ok)).resolves.toMatchObject({ leaseGeneration: 3 });

    const mismatch = dependencies();
    mismatch.readRequestScope = vi.fn(async () => ({
      projectDigest: collaborationDigest("project", PROJECT), taskDigest: collaborationDigest("task", "task_other"), status: "running", revision: 2,
    }));
    await expect(claimCollaborationAttemptCommand({
      projectId: PROJECT, taskId: TASK, requestId: REQUEST, attemptId: ATTEMPT, commandId: "cmd-claim", workerId: "worker-1",
      expectedLeaseGeneration: 1, leaseDurationMs: 60_000,
    }, mismatch)).rejects.toMatchObject({ code: "collaboration_request_scope_mismatch" });
  });
});
