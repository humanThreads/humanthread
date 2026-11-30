import { describe, expect, it, vi } from "vitest";

import {
  pollSmartTeamAttempts,
  type SmartTeamAttemptPollerDependencies,
} from "./smart-team-attempt-poller";

/**
 * 并发与主节点闸门。
 *
 * 背景：原实现每轮只取 `attempts[0]`，且 CLI 模式同步执行，`pollInFlight` 期间不再认领，
 * 因此同一网关的并发恒为 1 —— 「同任务两位专家并行」在网关侧结构上不可能发生。
 * 另外备节点同样启动轮询，且不经过 leaderGuard，切主窗口内两个节点会抢同一 attempt。
 */

const attempt = (index: number) => ({
  attemptId: String(index).repeat(32).slice(0, 32),
  requestId: String(index + 5).repeat(32).slice(0, 32),
  attemptNo: index,
  leaseGeneration: 1,
  capabilityVersionId: "c".repeat(32),
  executionTarget: "local_gateway",
  objective: `attempt-${index}`,
});

function base(overrides: Partial<SmartTeamAttemptPollerDependencies> = {}) {
  const attempts = [attempt(1), attempt(2), attempt(3)];
  const deps = {
    list: vi.fn(async () => ({ ok: true as const, value: attempts })),
    claim: vi.fn(async ({ attemptId }: { attemptId: string }) => ({
      ok: true as const,
      value: { attemptId, leaseGeneration: 2, leaseExpiresAt: "2026-11-30T00:01:00.000Z", duplicate: false },
    })),
    report: vi.fn(async ({ attemptId }: { attemptId: string }) => ({
      ok: true as const,
      value: { requestId: "b".repeat(32), attemptId, duplicate: false, taskEffect: "none" as const, revision: 2 },
    })),
    executor: {
      ready: vi.fn(async () => ({ ok: true as const })),
      execute: vi.fn(async ({ attempt }: { attempt: { attemptId: string } }) => ({
        artifactVersion: `sha256:${attempt.attemptId}`,
        fingerprint: attempt.attemptId,
        status: "succeeded" as const,
      })),
    },
    workerId: "worker-1",
    ...overrides,
  };
  return deps as unknown as SmartTeamAttemptPollerDependencies;
}

describe("attempt polling concurrency", () => {
  it("claims and runs several attempts in the same round", async () => {
    const deps = base();
    const outcomes = await pollSmartTeamAttempts(deps, { maxConcurrent: 3 });
    expect(outcomes).toHaveLength(3);
    expect(outcomes.every((outcome) => outcome.status === "completed")).toBe(true);
    expect(deps.claim).toHaveBeenCalledTimes(3);
  });

  it("never exceeds the configured concurrency limit", async () => {
    const deps = base();
    const outcomes = await pollSmartTeamAttempts(deps, { maxConcurrent: 2 });
    expect(outcomes).toHaveLength(2);
    expect(deps.claim).toHaveBeenCalledTimes(2);
  });

  it("skips attempts the executor is not ready for without burning their lease", async () => {
    const deps = base();
    deps.executor!.ready = vi.fn(async ({ attempt: candidate }: { attempt: { attemptNo: number } }) => (
      candidate.attemptNo === 2 ? { ok: false as const, reason: "model_not_configured" } : { ok: true as const }
    ));
    const outcomes = await pollSmartTeamAttempts(deps, { maxConcurrent: 3 });
    expect(outcomes.filter((outcome) => outcome.status === "skipped")).toHaveLength(1);
    expect(deps.claim).toHaveBeenCalledTimes(2);
  });

  it("keeps a single attempt's failure from aborting its siblings", async () => {
    const deps = base();
    deps.report = vi.fn(async ({ attemptId }: { attemptId: string }) => {
      if (attemptId === attempt(2).attemptId) throw new Error("platform_rejected");
      return {
        ok: true as const,
        value: { requestId: "b".repeat(32), attemptId, duplicate: false, taskEffect: "none" as const, revision: 2 },
      };
    });
    const outcomes = await pollSmartTeamAttempts(deps, { maxConcurrent: 3 });
    expect(outcomes.filter((outcome) => outcome.status === "completed")).toHaveLength(2);
    expect(outcomes.filter((outcome) => outcome.status === "failed")).toHaveLength(1);
  });

  it("claims nothing while this node is not the leader", async () => {
    const deps = base({ isLeader: async () => false });
    const outcomes = await pollSmartTeamAttempts(deps, { maxConcurrent: 3 });
    expect(outcomes).toEqual([{ status: "idle", reason: "not_leader" }]);
    expect(deps.claim).not.toHaveBeenCalled();
  });
});
