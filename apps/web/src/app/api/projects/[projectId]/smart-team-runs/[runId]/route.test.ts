import { beforeEach, describe, expect, it, vi } from "vitest";
import { POST } from "./route";

const mocks = vi.hoisted(() => ({ actor: vi.fn(), act: vi.fn() }));
vi.mock("@/lib/workbench/workbench-api-session", () => ({ resolveWorkbenchApiActor: mocks.actor }));
vi.mock("@/lib/orchestration/smart-team-runtime-commands", () => ({ actOnSmartTeamRun: mocks.act, SmartTeamRuntimeError: class extends Error {} }));
const runId = "a".repeat(32);
const context = { params: Promise.resolve({ projectId: "p1", runId }) };
function send(command: unknown, headers: Record<string, string> = {}) {
  return POST(new Request("https://example.test/api", { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(command) }), context);
}
beforeEach(() => { vi.resetAllMocks(); mocks.actor.mockResolvedValue({ userId: "u1" }); });
describe("智能团队运行操作接口", () => {
  it("拒绝伪造身份、执行器回调、生产部署、缺理由的退回和跨站写入", async () => {
    const pause = { type: "pause", commandId: "x", expectedRevision: 1 };
    expect((await send(pause, { "sec-fetch-site": "cross-site" })).status).toBe(403);
    expect((await send({ ...pause, actor: "other" })).status).toBe(400);
    expect((await send({ type: "acknowledge_pause", commandId: "x", stepKey: "a", round: 1, attempt: 1, actorKind: "executor" })).status).toBe(400);
    expect((await send({ type: "deploy", commandId: "x", expectedRevision: 1 })).status).toBe(400);
    expect((await send({ type: "decide_gate", commandId: "x", expectedRevision: 1, stepKey: "g", round: 1, attempt: 1, decision: "return", returnTo: "a", reviewedEvidence: [] })).status).toBe(400);
    expect(mocks.act).not.toHaveBeenCalled();
  });
  it("通过动作使用路由和会话范围，不接受审批输出需由后端生成", async () => {
    const approval = { type: "decide_gate", commandId: "x", expectedRevision: 1, stepKey: "g", round: 1, attempt: 1, decision: "approve", reviewedEvidence: [] };
    expect((await send({ ...approval, outputs: [{ key: "fake" }] })).status).toBe(400);
    mocks.act.mockResolvedValue({ status: "accepted" });
    const result = await send({ ...approval, outputs: [] });
    expect(await result.json()).toEqual({ ok: true, result: { status: "accepted" } });
    expect(mocks.act).toHaveBeenCalledExactlyOnceWith({ projectId: "p1", runId, userId: "u1" }, approval);
  });
});
