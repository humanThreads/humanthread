import { describe, expect, it, vi } from "vitest";
import { pollSmartTeamAttemptOnce, type SmartTeamAttemptPollerDependencies } from "./smart-team-attempt-poller";

const attempt = { attemptId: "a".repeat(32), requestId: "b".repeat(32), attemptNo: 1, leaseGeneration: 1, capabilityVersionId: "c".repeat(32), executionTarget: "local_gateway", objective: "核验" };
const base = () => ({
  list: vi.fn(async () => ({ ok: true as const, value: [attempt] })),
  claim: vi.fn(async () => ({ ok: true as const, value: { attemptId: attempt.attemptId, leaseGeneration: 2, leaseExpiresAt: "2026-11-24T00:01:00.000Z", duplicate: false } })),
  report: vi.fn(async () => ({ ok: true as const, value: { requestId: attempt.requestId, attemptId: attempt.attemptId, duplicate: false, taskEffect: "none" as const, revision: 2 } })),
  executor: { ready: vi.fn(async () => ({ ok: true as const })), execute: vi.fn(async () => ({ artifactVersion: "v1", fingerprint: "0".repeat(64), status: "succeeded" as const })) },
  workerId: "worker-1",
});
describe("智能团队尝试轮询", () => {
  it("执行器未配置时不认领", async () => {
    const deps = { ...base(), executor: null } as never;
    await expect(pollSmartTeamAttemptOnce(deps)).resolves.toEqual({ status: "idle", reason: "executor_not_configured" });
    expect(deps.claim).not.toHaveBeenCalled();
  });
  it("执行器就绪后 claim、执行、report，不推进父任务", async () => {
    const deps = base() as unknown as SmartTeamAttemptPollerDependencies;
    await expect(pollSmartTeamAttemptOnce(deps)).resolves.toEqual({ status: "completed", attemptId: attempt.attemptId, leaseGeneration: 2 });
    expect(deps.claim).toHaveBeenCalledWith(expect.objectContaining({ attemptId: attempt.attemptId, expectedLeaseGeneration: 1 }));
    expect(deps.report).toHaveBeenCalledWith(expect.objectContaining({ attemptId: attempt.attemptId, leaseGeneration: 2, artifactVersion: "v1" }));
  });
  it("执行器未就绪时跳过且不占用租约", async () => {
    const deps = base(); deps.executor.ready = vi.fn(async () => ({ ok: false as const, reason: "model_not_configured" }));
    await expect(pollSmartTeamAttemptOnce(deps as never)).resolves.toEqual({ status: "skipped", attemptId: attempt.attemptId, reason: "model_not_configured" });
    expect(deps.claim).not.toHaveBeenCalled();
  });
});

describe("智能团队尝试轮询：账本事件", () => {
  it("认领、开始执行与终态都会写账本事件", async () => {
    const events: Array<Record<string, unknown>> = [];
    const deps = { ...base(), onAttemptState: (event: Record<string, unknown>) => events.push(event) } as unknown as SmartTeamAttemptPollerDependencies;
    await pollSmartTeamAttemptOnce(deps);
    expect(events.map((event) => event.state)).toEqual(["claimed", "running", "succeeded"]);
    expect(events[0]).toMatchObject({ attemptId: attempt.attemptId, requestId: attempt.requestId, leaseGeneration: 2 });
  });

  it("执行失败时账本记录失败原因", async () => {
    const events: Array<Record<string, unknown>> = [];
    const deps = base() as never as SmartTeamAttemptPollerDependencies & { onAttemptState: (event: Record<string, unknown>) => void };
    deps.executor.execute = vi.fn(async () => ({ artifactVersion: "v1", fingerprint: "0".repeat(64), status: "failed" as const }));
    deps.onAttemptState = (event) => events.push(event);
    await pollSmartTeamAttemptOnce(deps);
    expect(events.at(-1)).toMatchObject({ state: "failed" });
  });

  it("账本回调抛错不影响执行与回报", async () => {
    const deps = { ...base(), onAttemptState: () => { throw new Error("ledger_down"); } } as unknown as SmartTeamAttemptPollerDependencies;
    await expect(pollSmartTeamAttemptOnce(deps)).resolves.toEqual({
      status: "completed", attemptId: attempt.attemptId, leaseGeneration: 2,
    });
    expect(deps.report).toHaveBeenCalled();
  });
});

describe("智能团队尝试轮询（Worker 异步派发）", () => {
  it("执行器提供 dispatch 时只派发并立即返回，不等待结果", async () => {
    const deps = base() as unknown as SmartTeamAttemptPollerDependencies;
    const dispatch = vi.fn(async () => undefined);
    (deps.executor as { dispatch?: unknown }).dispatch = dispatch;
    await expect(pollSmartTeamAttemptOnce(deps)).resolves.toEqual({
      status: "dispatched", attemptId: attempt.attemptId, leaseGeneration: 2,
    });
    expect(dispatch).toHaveBeenCalledWith({
      attempt: expect.objectContaining({ attemptId: attempt.attemptId }),
      workerId: "worker-1",
      leaseGeneration: 2,
    });
    expect(deps.report).not.toHaveBeenCalled();
    expect(deps.executor!.execute).not.toHaveBeenCalled();
  });
});
