import { describe, expect, it, vi } from "vitest";
import type { PrismaClient } from "@prisma/client";
import {
  cancelCollaborationRequestRecord,
  claimCollaborationAttemptRecord,
  collaborationDigest,
  createCollaborationRequestRecord,
  decideCollaborationRequestRecord,
  recordCollaborationResultRecord,
  renewCollaborationAttemptLeaseRecord,
  startCollaborationAttemptRecord,
} from "./collaboration-contract-store";

const CREATE = {
  projectId: "project_1",
  taskId: "task_1",
  createdByUserId: "user_owner",
  commandId: "cmd-create",
  questionSnapshot: { title: "为什么首屏失败率上升", body: "请分析埋点与漏斗" },
  expectedArtifact: { kind: "analysis", format: "markdown" },
} as const;

function fixture(taskExists = true) {
  const requests = new Map<string, any>();
  const attempts = new Map<string, any>();
  const receipts = new Map<string, any>();
  const outbox: any[] = [];
  const taskUpdate = vi.fn();
  const tx: any = {
    task: {
      findFirst: vi.fn(async ({ where }: any) => taskExists && where.id === "task_1" && where.projectId === "project_1" ? { id: "task_1" } : null),
      update: taskUpdate,
    },
    collaborationRequestRecord: {
      findUnique: vi.fn(async ({ where }: any) => {
        const row = requests.get(where.id);
        if (!row) return null;
        return {
          ...row,
          attempts: [...attempts.values()].filter((attempt) => attempt.requestId === row.id).sort((a, b) => a.attemptNo - b.attemptNo),
          receipts: [...receipts.values()].filter((receipt) => receipt.requestId === row.id),
        };
      }),
      create: vi.fn(async ({ data }: any) => {
        const row = { ...data, createdAt: new Date(), updatedAt: new Date() };
        requests.set(data.id, row);
        return row;
      }),
      updateMany: vi.fn(async ({ where, data }: any) => {
        const row = requests.get(where.id);
        if (!row || (where.revision !== undefined && row.revision !== where.revision)) return { count: 0 };
        Object.assign(row, data);
        return { count: 1 };
      }),
    },
    collaborationAttemptRecord: {
      create: vi.fn(async ({ data }: any) => {
        const row = { ...data, createdAt: new Date(), updatedAt: new Date() };
        attempts.set(data.id, row);
        return row;
      }),
      updateMany: vi.fn(async ({ where, data }: any) => {
        const rows = [...attempts.values()].filter((attempt) => {
          if (typeof where.id === "string" && attempt.id !== where.id) return false;
          if (where.id && typeof where.id === "object" && "not" in where.id && attempt.id === where.id.not) return false;
          if (where.requestId !== undefined && attempt.requestId !== where.requestId) return false;
          if (where.status !== undefined && attempt.status !== where.status) return false;
          if (where.leaseGeneration !== undefined && attempt.leaseGeneration !== where.leaseGeneration) return false;
          return true;
        });
        for (const row of rows) Object.assign(row, data);
        return { count: rows.length };
      }),
    },
    collaborationCommandReceiptRecord: {
      create: vi.fn(async ({ data }: any) => {
        const row = { ...data, createdAt: new Date() };
        receipts.set(data.id, row);
        return row;
      }),
    },
    outboxMessage: {
      create: vi.fn(async ({ data }: any) => {
        outbox.push(data);
        return data;
      }),
    },
  };
  const db = { $transaction: vi.fn(async (fn: any) => fn(tx)) } as unknown as PrismaClient;
  return { db, tx, requests, attempts, receipts, outbox, taskUpdate };
}

async function created(fx = fixture()) {
  const result = await createCollaborationRequestRecord(CREATE, fx.db);
  return { fx, result };
}

async function started(fx = fixture(), commandId = "cmd-a", target: "local_gateway" | "linux_worker" = "local_gateway") {
  const { result } = await created(fx);
  const attempt = await startCollaborationAttemptRecord({
    requestId: result.requestId,
    commandId,
    actorUserId: "user_expert_a",
    capabilityVersionId: "cap-v1",
    authorizedCapabilityVersionId: "cap-v1",
    executionTarget: target,
  }, fx.db);
  return { fx, requestId: result.requestId, attempt };
}

describe("专家协作仓库合同", () => {
  it("创建请求写入请求、命令回执和请求 outbox，并用同一命令幂等", async () => {
    const { fx, result } = await created();
    expect(result).toMatchObject({ created: true, status: "open", revision: 1 });
    expect(result.requestId).toMatch(/^[0-9a-f]{32}$/);
    expect(fx.requests.size).toBe(1);
    expect(fx.receipts.size).toBe(1);
    expect(fx.outbox).toHaveLength(1);
    expect(fx.outbox[0]).toMatchObject({ topic: "collaboration.request.created", aggregateId: result.requestId });

    const replay = await createCollaborationRequestRecord(CREATE, fx.db);
    expect(replay).toMatchObject({ requestId: result.requestId, created: false, revision: 1 });
    expect(fx.receipts.size).toBe(1);
    expect(fx.outbox).toHaveLength(1);

    await expect(createCollaborationRequestRecord({ ...CREATE, questionSnapshot: { title: "另一个问题" } }, fx.db))
      .rejects.toMatchObject({ code: "collaboration_command_conflict" });
  });

  it("同一任务可并行两条尝试，命令重放不重复写请求/回执/outbox", async () => {
    const fx = fixture();
    const { result } = await created(fx);
    const a = await startCollaborationAttemptRecord({
      requestId: result.requestId, commandId: "cmd-a", actorUserId: "expert-a",
      capabilityVersionId: "cap-v1", authorizedCapabilityVersionId: "cap-v1", executionTarget: "local_gateway",
    }, fx.db);
    const b = await startCollaborationAttemptRecord({
      requestId: result.requestId, commandId: "cmd-b", actorUserId: "expert-b",
      capabilityVersionId: "cap-v1", authorizedCapabilityVersionId: "cap-v1", executionTarget: "linux_worker",
    }, fx.db);
    expect(a.created).toBe(true);
    expect(b.created).toBe(true);
    expect(a.attemptId).not.toBe(b.attemptId);
    expect(fx.attempts.size).toBe(2);
    expect(fx.requests.get(result.requestId)).toMatchObject({ status: "running", revision: 3 });
    expect(fx.outbox).toHaveLength(3);

    const replay = await startCollaborationAttemptRecord({
      requestId: result.requestId, commandId: "cmd-a", actorUserId: "expert-a",
      capabilityVersionId: "cap-v1", authorizedCapabilityVersionId: "cap-v1", executionTarget: "local_gateway",
    }, fx.db);
    expect(replay).toMatchObject({ attemptId: a.attemptId, created: false, revision: 3 });
    expect(fx.attempts.size).toBe(2);
    expect(fx.outbox).toHaveLength(3);
  });

  it("retry 替换旧尝试；旧尝试迟到结果被拒，新尝试结果写入 outbox", async () => {
    const { fx, requestId, attempt: first } = await started();
    const retry = await startCollaborationAttemptRecord({
      requestId, commandId: "cmd-retry", actorUserId: "user_expert_a",
      capabilityVersionId: "cap-v1", authorizedCapabilityVersionId: "cap-v1",
      executionTarget: "local_gateway", mode: "retry",
    }, fx.db);
    expect(fx.attempts.get(first.attemptId)).toMatchObject({ status: "superseded" });
    expect(retry.created).toBe(true);
    await expect(recordCollaborationResultRecord({
      requestId, attemptId: first.attemptId, leaseGeneration: first.leaseGeneration,
      capabilityVersionId: "cap-v1", authorizedCapabilityVersionId: "cap-v1",
      artifactVersion: "late", fingerprint: "late-fingerprint",
    }, fx.db)).rejects.toMatchObject({ code: "stale_attempt" });

    const accepted = await recordCollaborationResultRecord({
      requestId, attemptId: retry.attemptId, leaseGeneration: retry.leaseGeneration,
      capabilityVersionId: "cap-v1", authorizedCapabilityVersionId: "cap-v1",
      artifactVersion: "artifact-v2", fingerprint: "sha-2",
    }, fx.db);
    expect(accepted).toMatchObject({ duplicate: false, taskEffect: "none" });
    expect(fx.requests.get(requestId)).toMatchObject({ status: "delivered" });
    expect(fx.outbox.some((message) => message.topic === "collaboration.attempt.result")).toBe(true);
  });

  it("结果校验租约、产物版本与幂等，且不更新父任务", async () => {
    const { fx, requestId, attempt } = await started();
    await expect(recordCollaborationResultRecord({
      requestId, attemptId: attempt.attemptId, leaseGeneration: attempt.leaseGeneration - 1,
      capabilityVersionId: "cap-v1", authorizedCapabilityVersionId: "cap-v1",
      artifactVersion: "a", fingerprint: "f",
    }, fx.db)).rejects.toMatchObject({ code: "stale_lease" });
    await expect(recordCollaborationResultRecord({
      requestId, attemptId: attempt.attemptId, leaseGeneration: attempt.leaseGeneration,
      capabilityVersionId: "cap-v1", authorizedCapabilityVersionId: "cap-v1",
      artifactVersion: "", fingerprint: "f",
    }, fx.db)).rejects.toMatchObject({ code: "artifact_version_required" });

    const accepted = await recordCollaborationResultRecord({
      requestId, attemptId: attempt.attemptId, leaseGeneration: attempt.leaseGeneration,
      capabilityVersionId: "cap-v1", authorizedCapabilityVersionId: "cap-v1",
      artifactVersion: "artifact-v1", fingerprint: "sha-1",
    }, fx.db);
    expect(accepted).toMatchObject({ duplicate: false, taskEffect: "none" });
    expect(fx.taskUpdate).not.toHaveBeenCalled();
    const outboxCount = fx.outbox.length;
    const duplicate = await recordCollaborationResultRecord({
      requestId, attemptId: attempt.attemptId, leaseGeneration: attempt.leaseGeneration,
      capabilityVersionId: "cap-v1", authorizedCapabilityVersionId: "cap-v1",
      artifactVersion: "artifact-v1", fingerprint: "sha-1",
    }, fx.db);
    expect(duplicate).toMatchObject({ duplicate: true, taskEffect: "none" });
    expect(fx.outbox).toHaveLength(outboxCount);
    expect(fx.taskUpdate).not.toHaveBeenCalled();
  });

  it("取消请求写入 outbox 并把 active 尝试置为 cancelled，重复取消不再写", async () => {
    const { fx, requestId, attempt } = await started();
    const cancelled = await cancelCollaborationRequestRecord({ requestId, commandId: "cmd-cancel", reason: "负责人取消" }, fx.db);
    expect(cancelled).toMatchObject({ cancelled: true });
    expect(fx.requests.get(requestId)).toMatchObject({ status: "cancelled" });
    expect(fx.attempts.get(attempt.attemptId)).toMatchObject({ status: "cancelled" });
    const count = fx.outbox.length;
    const again = await cancelCollaborationRequestRecord({ requestId, commandId: "cmd-cancel", reason: "负责人取消" }, fx.db);
    expect(again).toMatchObject({ cancelled: true });
    expect(fx.outbox).toHaveLength(count);
    await expect(startCollaborationAttemptRecord({
      requestId, commandId: "cmd-new", actorUserId: "expert-a",
      capabilityVersionId: "cap-v1", authorizedCapabilityVersionId: "cap-v1", executionTarget: "local_gateway",
    }, fx.db)).rejects.toMatchObject({ code: "request_cancelled" });
  });

  it("预算上限阻止超额尝试，摘要使用稳定 MD5", async () => {
    const fx = fixture();
    const createdResult = await createCollaborationRequestRecord({ ...CREATE, budgetLimitMicroUsd: 100 }, fx.db);
    await expect(startCollaborationAttemptRecord({
      requestId: createdResult.requestId, commandId: "cmd-a", actorUserId: "expert-a",
      capabilityVersionId: "cap-v1", authorizedCapabilityVersionId: "cap-v1", executionTarget: "local_gateway",
      budgetReservationMicroUsd: 80,
    }, fx.db)).resolves.toMatchObject({ created: true });
    await expect(startCollaborationAttemptRecord({
      requestId: createdResult.requestId, commandId: "cmd-b", actorUserId: "expert-b",
      capabilityVersionId: "cap-v1", authorizedCapabilityVersionId: "cap-v1", executionTarget: "linux_worker",
      budgetReservationMicroUsd: 30,
    }, fx.db)).rejects.toMatchObject({ code: "collaboration_budget_exceeded" });
    expect(collaborationDigest("task", "task_1")).toMatch(/^[0-9a-f]{32}$/);
    expect(collaborationDigest("task", "task_1")).not.toBe(collaborationDigest("project", "task_1"));
  });

  it("claim 建立租约，旧代次不能再被第二个执行者认领", async () => {
    const { fx, requestId, attempt } = await started();
    const claim = await claimCollaborationAttemptRecord({
      requestId, attemptId: attempt.attemptId, commandId: "cmd-claim", workerId: "worker-1",
      expectedLeaseGeneration: attempt.leaseGeneration, leaseDurationMs: 60_000,
    }, fx.db);
    expect(claim.duplicate).toBe(false);
    expect(claim.leaseGeneration).toBe(attempt.leaseGeneration + 1);
    expect(Date.parse(claim.leaseExpiresAt)).toBeGreaterThan(Date.now());
    expect(fx.attempts.get(attempt.attemptId)).toMatchObject({
      status: "active",
      leaseOwnerDigest: collaborationDigest("worker", "worker-1"),
    });
    expect(fx.outbox.some((message) => message.topic === "collaboration.attempt.claimed")).toBe(true);

    const replay = await claimCollaborationAttemptRecord({
      requestId, attemptId: attempt.attemptId, commandId: "cmd-claim", workerId: "worker-1",
      expectedLeaseGeneration: attempt.leaseGeneration, leaseDurationMs: 60_000,
    }, fx.db);
    expect(replay).toMatchObject({ duplicate: true, leaseGeneration: claim.leaseGeneration });

    await expect(claimCollaborationAttemptRecord({
      requestId, attemptId: attempt.attemptId, commandId: "cmd-claim-2", workerId: "worker-2",
      expectedLeaseGeneration: attempt.leaseGeneration, leaseDurationMs: 60_000,
    }, fx.db)).rejects.toMatchObject({ code: "collaboration_attempt_leased" });

    const accepted = await recordCollaborationResultRecord({
      requestId, attemptId: attempt.attemptId, leaseGeneration: claim.leaseGeneration,
      capabilityVersionId: "cap-v1", authorizedCapabilityVersionId: "cap-v1",
      artifactVersion: "artifact-claimed", fingerprint: "sha-claimed",
    }, fx.db);
    expect(accepted).toMatchObject({ duplicate: false, taskEffect: "none" });
  });

  it("续租只允许当前租约持有者，并递增代次、延长到期时间", async () => {
    const { fx, requestId, attempt } = await started();
    const claim = await claimCollaborationAttemptRecord({
      requestId, attemptId: attempt.attemptId, commandId: "cmd-claim", workerId: "worker-1",
      expectedLeaseGeneration: attempt.leaseGeneration, leaseDurationMs: 60_000,
    }, fx.db);
    const renewed = await renewCollaborationAttemptLeaseRecord({
      requestId, attemptId: attempt.attemptId, commandId: "cmd-renew", workerId: "worker-1",
      expectedLeaseGeneration: claim.leaseGeneration, leaseDurationMs: 120_000,
    }, fx.db);
    expect(renewed.duplicate).toBe(false);
    expect(renewed.leaseGeneration).toBe(claim.leaseGeneration + 1);
    expect(Date.parse(renewed.leaseExpiresAt)).toBeGreaterThan(Date.parse(claim.leaseExpiresAt));
    expect(fx.outbox.some((message) => message.topic === "collaboration.attempt.lease_renewed")).toBe(true);

    const replay = await renewCollaborationAttemptLeaseRecord({
      requestId, attemptId: attempt.attemptId, commandId: "cmd-renew", workerId: "worker-1",
      expectedLeaseGeneration: claim.leaseGeneration, leaseDurationMs: 120_000,
    }, fx.db);
    expect(replay.duplicate).toBe(true);
    await expect(renewCollaborationAttemptLeaseRecord({
      requestId, attemptId: attempt.attemptId, commandId: "cmd-renew-wrong", workerId: "worker-2",
      expectedLeaseGeneration: renewed.leaseGeneration, leaseDurationMs: 120_000,
    }, fx.db)).rejects.toMatchObject({ code: "collaboration_lease_owner_mismatch" });
    await expect(renewCollaborationAttemptLeaseRecord({
      requestId, attemptId: attempt.attemptId, commandId: "cmd-renew-stale", workerId: "worker-1",
      expectedLeaseGeneration: claim.leaseGeneration, leaseDurationMs: 120_000,
    }, fx.db)).rejects.toMatchObject({ code: "collaboration_lease_conflict" });
  });

  it("取消后不能再 claim", async () => {
    const { fx, requestId, attempt } = await started();
    await cancelCollaborationRequestRecord({ requestId, commandId: "cmd-cancel", reason: "停止" }, fx.db);
    await expect(claimCollaborationAttemptRecord({
      requestId, attemptId: attempt.attemptId, commandId: "cmd-claim", workerId: "worker-1",
      expectedLeaseGeneration: attempt.leaseGeneration, leaseDurationMs: 60_000,
    }, fx.db)).rejects.toMatchObject({ code: "request_cancelled" });
  });
  it("开始尝试冻结输入、模型、资源与输入产物版本", async () => {
    const fx = fixture();
    const { result } = await created(fx);
    const inputSnapshot = { goal: "分析首屏失败率", constraints: ["只读"] };
    const modelPolicySnapshot = { siteId: "site-1", provider: "codex", model: "gpt-5" };
    const resourceRequirements = { cpu: 2, memoryMiB: 1024 };
    const inputArtifactVersions = [{ key: "spec", version: "v1" }];
    const attempt = await startCollaborationAttemptRecord({
      requestId: result.requestId, commandId: "cmd-a", actorUserId: "expert-a",
      capabilityVersionId: "cap-v1", authorizedCapabilityVersionId: "cap-v1",
      executionTarget: "local_gateway",
      inputSnapshot, modelPolicySnapshot, resourceRequirements, inputArtifactVersions,
    }, fx.db);
    expect(fx.attempts.get(attempt.attemptId)).toMatchObject({
      inputSnapshot, modelPolicySnapshot, resourceRequirements, inputArtifactVersions,
    });
  });

  it("负责人可采纳/退回/补材料并写决定 outbox，过期修订拒绝", async () => {
    const fx = fixture();
    const { result } = await created(fx);
    const decided = await decideCollaborationRequestRecord({
      requestId: result.requestId, decision: "accepted", reason: "证据充分", actorUserId: "user_owner", expectedRevision: 1,
    }, fx.db);
    expect(decided).toMatchObject({ requestId: result.requestId, status: "accepted", revision: 2 });
    expect(fx.requests.get(result.requestId)).toMatchObject({ status: "accepted", decision: "accepted", decisionReason: "证据充分" });
    expect(fx.outbox.some((message) => message.topic === "collaboration.request.decided")).toBe(true);
    await expect(decideCollaborationRequestRecord({
      requestId: result.requestId, decision: "rework", reason: "已过期", actorUserId: "user_owner", expectedRevision: 1,
    }, fx.db)).rejects.toMatchObject({ code: "collaboration_concurrent_update" });
  });

  it("复审/补材料可创建带 parentRequestId 的后续请求", async () => {
    const fx = fixture();
    const first = await created(fx);
    const follow = await createCollaborationRequestRecord({
      ...CREATE,
      commandId: "cmd-follow",
      parentRequestId: first.result.requestId,
      questionSnapshot: { title: "基于新证据复审" },
    }, fx.db);
    expect(fx.requests.get(follow.requestId)).toMatchObject({ parentRequestId: first.result.requestId });
  });

})
