import { describe, expect, it } from "vitest";
import {
  cancelCollaborationRequest,
  CollaborationContractError,
  createCollaborationRequest,
  recordCollaborationResult,
  startCollaborationAttempt,
  type CollaborationExecutionTarget,
  type CollaborationRequest,
} from "./collaboration-contract";

const BASE = {
  projectId: "project_1",
  taskId: "task_1",
  createdBy: "user_owner",
  commandId: "cmd-create",
} as const;

const create = (commandId = BASE.commandId): CollaborationRequest => createCollaborationRequest({ ...BASE, commandId });

function start(
  request: CollaborationRequest,
  input: Partial<Parameters<typeof startCollaborationAttempt>[1]> & { commandId: string; actorId: string; capabilityVersionId: string; executionTarget: CollaborationExecutionTarget },
) {
  return startCollaborationAttempt(request, {
    authorizedCapabilityVersionId: input.capabilityVersionId,
    mode: "parallel",
    now: "2026-11-22T08:00:00.000Z",
    ...input,
  });
}

function expectCode(fn: () => unknown, code: string) {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(CollaborationContractError);
    expect((error as CollaborationContractError).code).toBe(code);
    return;
  }
  throw new Error(`expected ${code}`);
}

describe("协作请求与执行尝试合同", () => {
  it("请求和尝试使用稳定、互不相同的小写 MD5(32) 身份", () => {
    const request = create();
    expect(request.id).toMatch(/^[0-9a-f]{32}$/);
    expect(create().id).toBe(request.id);
    expect(request.status).toBe("open");
    expect(request.revision).toBe(1);

    const local = start(request, { commandId: "cmd-a", actorId: "expert-a", capabilityVersionId: "cap-v1", executionTarget: "local_gateway" });
    const linux = start(local.request, { commandId: "cmd-b", actorId: "expert-b", capabilityVersionId: "cap-v1", executionTarget: "linux_worker" });
    expect(local.attempt.id).toMatch(/^[0-9a-f]{32}$/);
    expect(linux.attempt.id).toMatch(/^[0-9a-f]{32}$/);
    expect(linux.attempt.id).not.toBe(local.attempt.id);
    expect(linux.request.attempts.map((attempt) => attempt.id)).toEqual([local.attempt.id, linux.attempt.id]);
    expect(linux.request.revision).toBe(3);
    expect(linux.attempt.requestRevision).toBe(3);
  });

  it("同一任务的两个并行尝试各自保有身份，结果互不覆盖", () => {
    const request = create();
    const a = start(request, { commandId: "cmd-a", actorId: "expert-a", capabilityVersionId: "cap-v1", executionTarget: "local_gateway" });
    const b = start(a.request, { commandId: "cmd-b", actorId: "expert-b", capabilityVersionId: "cap-v1", executionTarget: "linux_worker" });

    const first = recordCollaborationResult(b.request, {
      attemptId: a.attempt.id, leaseGeneration: a.attempt.leaseGeneration, capabilityVersionId: "cap-v1",
      authorizedCapabilityVersionId: "cap-v1", artifactVersion: "artifact-a-v1", fingerprint: "sha-a", now: "2026-11-22T08:01:00.000Z",
    });
    expect(first.request.status).toBe("running");
    expect(first.request.attempts.find((attempt) => attempt.id === a.attempt.id)?.status).toBe("succeeded");
    expect(first.request.attempts.find((attempt) => attempt.id === b.attempt.id)?.status).toBe("active");

    const second = recordCollaborationResult(first.request, {
      attemptId: b.attempt.id, leaseGeneration: b.attempt.leaseGeneration, capabilityVersionId: "cap-v1",
      authorizedCapabilityVersionId: "cap-v1", artifactVersion: "artifact-b-v1", fingerprint: "sha-b", now: "2026-11-22T08:02:00.000Z",
    });
    expect(second.request.status).toBe("delivered");
    expect(second.request.attempts.map((attempt) => [attempt.id, attempt.status, attempt.result?.artifactVersion])).toEqual([
      [a.attempt.id, "succeeded", "artifact-a-v1"],
      [b.attempt.id, "succeeded", "artifact-b-v1"],
    ]);
  });

  it("重试会替换旧所有权，旧尝试的迟到回报不能接管新尝试", () => {
    const request = create();
    const first = start(request, { commandId: "cmd-a", actorId: "expert-a", capabilityVersionId: "cap-v1", executionTarget: "local_gateway" });
    const retry = startCollaborationAttempt(first.request, {
      commandId: "cmd-retry", actorId: "expert-a", capabilityVersionId: "cap-v1", authorizedCapabilityVersionId: "cap-v1",
      executionTarget: "local_gateway", mode: "retry", now: "2026-11-22T08:03:00.000Z",
    });
    expect(retry.request.attempts.find((attempt) => attempt.id === first.attempt.id)?.status).toBe("superseded");
    expect(retry.attempt.status).toBe("active");
    expect(retry.attempt.attempt).toBe(2);
    expectCode(() => recordCollaborationResult(retry.request, {
      attemptId: first.attempt.id, leaseGeneration: first.attempt.leaseGeneration, capabilityVersionId: "cap-v1",
      authorizedCapabilityVersionId: "cap-v1", artifactVersion: "late-old", fingerprint: "late-old",
    }), "stale_attempt");

    const accepted = recordCollaborationResult(retry.request, {
      attemptId: retry.attempt.id, leaseGeneration: retry.attempt.leaseGeneration, capabilityVersionId: "cap-v1",
      authorizedCapabilityVersionId: "cap-v1", artifactVersion: "artifact-new", fingerprint: "sha-new",
    });
    expect(accepted.request.status).toBe("delivered");
    expect(accepted.request.attempts.find((attempt) => attempt.id === retry.attempt.id)?.result?.artifactVersion).toBe("artifact-new");
  });

  it("相同命令与载荷重放返回原尝试，不同载荷返回冲突", () => {
    const request = create();
    const first = start(request, { commandId: "cmd-same", actorId: "expert-a", capabilityVersionId: "cap-v1", executionTarget: "local_gateway" });
    const replay = start(first.request, { commandId: "cmd-same", actorId: "expert-a", capabilityVersionId: "cap-v1", executionTarget: "local_gateway" });
    expect(replay.attempt.id).toBe(first.attempt.id);
    expect(replay.request.attempts).toHaveLength(1);
    expect(replay.request.revision).toBe(first.request.revision);
    expectCode(() => start(first.request, { commandId: "cmd-same", actorId: "expert-a", capabilityVersionId: "cap-v1", executionTarget: "linux_worker" }), "command_conflict");
  });

  it("拒绝过期租约、撤权后的新尝试与撤权后的结果", () => {
    const request = create();
    const attempt = start(request, { commandId: "cmd-a", actorId: "expert-a", capabilityVersionId: "cap-v1", executionTarget: "local_gateway" });
    expectCode(() => recordCollaborationResult(attempt.request, {
      attemptId: attempt.attempt.id, leaseGeneration: attempt.attempt.leaseGeneration - 1, capabilityVersionId: "cap-v1",
      authorizedCapabilityVersionId: "cap-v1", artifactVersion: "a", fingerprint: "f",
    }), "stale_lease");
    expectCode(() => recordCollaborationResult(attempt.request, {
      attemptId: attempt.attempt.id, leaseGeneration: attempt.attempt.leaseGeneration, capabilityVersionId: "cap-v1",
      authorizedCapabilityVersionId: "cap-v2", artifactVersion: "a", fingerprint: "f",
    }), "capability_revoked");
    expectCode(() => start(attempt.request, {
      commandId: "cmd-revoked", actorId: "expert-a", capabilityVersionId: "cap-v1", authorizedCapabilityVersionId: "cap-v2",
      executionTarget: "local_gateway",
    }), "capability_not_authorized");
  });

  it("结果幂等、产物版本必填，且专家结果不推进父任务状态", () => {
    const request = create();
    const attempt = start(request, { commandId: "cmd-a", actorId: "expert-a", capabilityVersionId: "cap-v1", executionTarget: "local_gateway" });
    const taskBefore = { id: "task_1", status: "in_progress", version: 7 };
    expectCode(() => recordCollaborationResult(attempt.request, {
      attemptId: attempt.attempt.id, leaseGeneration: attempt.attempt.leaseGeneration, capabilityVersionId: "cap-v1",
      authorizedCapabilityVersionId: "cap-v1", artifactVersion: "", fingerprint: "f",
    }), "artifact_version_required");

    const accepted = recordCollaborationResult(attempt.request, {
      attemptId: attempt.attempt.id, leaseGeneration: attempt.attempt.leaseGeneration, capabilityVersionId: "cap-v1",
      authorizedCapabilityVersionId: "cap-v1", artifactVersion: "artifact-v1", fingerprint: "sha-1",
    });
    expect(accepted.taskEffect).toBe("none");
    expect(taskBefore).toEqual({ id: "task_1", status: "in_progress", version: 7 });
    const duplicate = recordCollaborationResult(accepted.request, {
      attemptId: attempt.attempt.id, leaseGeneration: attempt.attempt.leaseGeneration, capabilityVersionId: "cap-v1",
      authorizedCapabilityVersionId: "cap-v1", artifactVersion: "artifact-v1", fingerprint: "sha-1",
    });
    expect(duplicate.duplicate).toBe(true);
    expect(duplicate.request.revision).toBe(accepted.request.revision);
    expectCode(() => recordCollaborationResult(accepted.request, {
      attemptId: attempt.attempt.id, leaseGeneration: attempt.attempt.leaseGeneration, capabilityVersionId: "cap-v1",
      authorizedCapabilityVersionId: "cap-v1", artifactVersion: "artifact-v2", fingerprint: "sha-2",
    }), "attempt_not_active");
  });

  it("取消请求后拒绝新尝试与迟到结果，重复取消保持幂等", () => {
    const request = create();
    const attempt = start(request, { commandId: "cmd-a", actorId: "expert-a", capabilityVersionId: "cap-v1", executionTarget: "local_gateway" });
    const cancelled = cancelCollaborationRequest(attempt.request, { commandId: "cmd-cancel", reason: "负责人取消", now: "2026-11-22T08:04:00.000Z" });
    expect(cancelled.status).toBe("cancelled");
    expect(cancelled.attempts.find((item) => item.id === attempt.attempt.id)?.status).toBe("cancelled");
    expectCode(() => start(cancelled, { commandId: "cmd-new", actorId: "expert-a", capabilityVersionId: "cap-v1", executionTarget: "local_gateway" }), "request_cancelled");
    expectCode(() => recordCollaborationResult(cancelled, {
      attemptId: attempt.attempt.id, leaseGeneration: attempt.attempt.leaseGeneration, capabilityVersionId: "cap-v1",
      authorizedCapabilityVersionId: "cap-v1", artifactVersion: "late", fingerprint: "late",
    }), "request_cancelled");
    const again = cancelCollaborationRequest(cancelled, { commandId: "cmd-cancel", reason: "负责人取消", now: "2026-11-22T08:05:00.000Z" });
    expect(again).toEqual(cancelled);
  });
});
