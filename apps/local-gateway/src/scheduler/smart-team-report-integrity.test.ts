import { describe, expect, it, vi } from "vitest";

import { pollSmartTeamAttemptOnce, type SmartTeamAttemptPollerDependencies } from "./smart-team-attempt-poller";

/**
 * 回报字段的真实性。
 *
 * 背景：轮询把 `capabilityVersionDigest` 直接填成 `capabilityVersionId` —— 用标识冒充
 * 摘要；平台侧若按摘要做比对会得到“永远相等”的假结论。平台未下发摘要时应当
 * 不报该字段（协议里它是可选的），而不是伪造一个看起来合法的值。
 */

const attempt = {
  attemptId: "a".repeat(32),
  requestId: "b".repeat(32),
  attemptNo: 1,
  leaseGeneration: 1,
  capabilityVersionId: "c".repeat(32),
  executionTarget: "local_gateway",
  objective: "核验",
};

function deps(overrides: Partial<SmartTeamAttemptPollerDependencies> = {}) {
  return {
    list: vi.fn(async () => ({ ok: true as const, value: [attempt] })),
    claim: vi.fn(async () => ({ ok: true as const, value: { attemptId: attempt.attemptId, leaseGeneration: 2, leaseExpiresAt: "2026-11-30T00:01:00.000Z", duplicate: false } })),
    report: vi.fn(async () => ({ ok: true as const, value: { requestId: attempt.requestId, attemptId: attempt.attemptId, duplicate: false, taskEffect: "none" as const, revision: 2 } })),
    executor: {
      ready: vi.fn(async () => ({ ok: true as const })),
      execute: vi.fn(async () => ({ artifactVersion: "sha256:abc", fingerprint: "d".repeat(64), status: "succeeded" as const })),
    },
    workerId: "worker-1",
    ...overrides,
  } as unknown as SmartTeamAttemptPollerDependencies;
}

describe("attempt report integrity", () => {
  it("does not report the capability id as if it were the capability digest", async () => {
    const dependencies = deps();
    await pollSmartTeamAttemptOnce(dependencies);
    const payload = (dependencies.report as unknown as { mock: { calls: Array<[Record<string, unknown>]> } }).mock.calls[0]![0];
    expect(payload.capabilityVersionDigest).toBeUndefined();
    expect(payload.authorizedCapabilityVersionDigest).toBeUndefined();
    // 标识本身仍然如实回报。
    expect(payload.capabilityVersionId).toBe(attempt.capabilityVersionId);
  });

  it("passes the real digest through when the platform provides one", async () => {
    const dependencies = deps({
      list: vi.fn(async () => ({
        ok: true as const,
        value: [{ ...attempt, capabilityVersionDigest: "e".repeat(64) }],
      })),
    });
    await pollSmartTeamAttemptOnce(dependencies);
    const payload = (dependencies.report as unknown as { mock: { calls: Array<[Record<string, unknown>]> } }).mock.calls[0]![0];
    expect(payload.capabilityVersionDigest).toBe("e".repeat(64));
    expect(payload.authorizedCapabilityVersionDigest).toBe("e".repeat(64));
  });

  it("refuses to report success when the executor produced no artifact version", async () => {
    const dependencies = deps();
    dependencies.executor!.execute = vi.fn(async () => ({
      artifactVersion: "",
      fingerprint: "",
      status: "succeeded" as const,
    }));
    await expect(pollSmartTeamAttemptOnce(dependencies)).rejects.toThrow(/artifact_position_missing/u);
    expect(dependencies.report).not.toHaveBeenCalled();
  });
});
