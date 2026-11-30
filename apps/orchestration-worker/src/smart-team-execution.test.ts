import { describe, expect, it, vi } from "vitest";
import { handleSmartTeamExecutionEvent } from "./smart-team-execution";

const now = new Date("2026-11-19T01:00:00Z");
const event = { eventType: "loop.node.completed", aggregateType: "loop_node", occurredAt: now.toISOString(), payload: { loopRunId: "child-loop", attemptId: "end-node-attempt", result: { fake: true } } };

describe("智能团队后端结果事件", () => {
  it("不接受网关任务成功或浏览器载荷作为证据，仅从服务端按 Loop 读取", async () => {
    const reconcile = vi.fn().mockResolvedValue({ handled: true, duplicate: false, revision: 4 });
    await expect(handleSmartTeamExecutionEvent(event, { now: () => now, reconcile })).resolves.toMatchObject({ handled: true });
    expect(reconcile).toHaveBeenCalledExactlyOnceWith({ loopRunId: "child-loop", now });
    reconcile.mockClear();
    for (const invalid of [{ ...event, eventType: "task.completed" }, { ...event, eventType: "gateway.event.applied" }, { ...event, aggregateType: "task" }]) {
      await expect(handleSmartTeamExecutionEvent(invalid, { now: () => now, reconcile })).resolves.toEqual({ handled: false, reason: "unrelated_event" });
    }
    expect(reconcile).not.toHaveBeenCalled();
  });
  it("结束节点事件也会回读绑定的 Agent 尝试，重复和未绑定 Loop 保留结果", async () => {
    const reconcile = vi.fn().mockResolvedValueOnce({ handled: false, reason: "binding_not_found" }).mockResolvedValueOnce({ handled: true, duplicate: true, revision: 7 });
    await expect(handleSmartTeamExecutionEvent(event, { now: () => now, reconcile })).resolves.toEqual({ handled: false, reason: "binding_not_found" });
    await expect(handleSmartTeamExecutionEvent(event, { now: () => now, reconcile })).resolves.toEqual({ handled: true, duplicate: true, revision: 7 });
  });
  it("损坏通知在读库前拒绝；CAS 异常传播供 outbox 重试", async () => {
    const reconcile = vi.fn().mockRejectedValue(Object.assign(new Error("conflict"), { code: "version_conflict" }));
    await expect(handleSmartTeamExecutionEvent({ ...event, payload: { loopRunId: "" } }, { now: () => now, reconcile })).rejects.toThrow(/无效/);
    expect(reconcile).not.toHaveBeenCalled();
    await expect(handleSmartTeamExecutionEvent({ ...event, eventType: "loop.node.failed" }, { now: () => now, reconcile })).rejects.toMatchObject({ code: "version_conflict" });
  });
});
