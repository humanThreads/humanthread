import { beforeEach, describe, expect, it, vi } from "vitest";
import { POST } from "./route";

const mocks = vi.hoisted(() => ({ actor: vi.fn(), dispatch: vi.fn() }));
vi.mock("@/lib/workbench/workbench-api-session", () => ({ resolveWorkbenchApiActor: mocks.actor }));
vi.mock("@/lib/orchestration/smart-team-dispatch", () => ({
  dispatchSmartTeamTask: mocks.dispatch, SmartTeamDispatchError: class extends Error {},
}));
const params = { params: Promise.resolve({ projectId: "p1" }) };
const request = { commandId: "cmd-1", teamId: "f".repeat(32), expectedTeamVersion: 2, milestoneId: "month",
  title: "标题", objective: "目标", scope: ["工作"], acceptanceCriteria: ["标准"], priority: 3 };
function post(data: unknown, headers: HeadersInit = {}) {
  return POST(new Request("https://int.example.test/api/projects/p1/smart-team-runs", {
    method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(data),
  }), params);
}
beforeEach(() => { vi.resetAllMocks(); mocks.actor.mockResolvedValue({ userId: "u1" }); });

describe("智能团队派发接口", () => {
  it("会话认证、跨源限制和严格载荷校验，不信任客户端项目与版本以外身份", async () => {
    mocks.actor.mockRejectedValueOnce(new Error("Workbench API authentication required"));
    expect((await post(request)).status).toBe(401);
    expect((await post(request, { "sec-fetch-site": "cross-site" })).status).toBe(403);
    expect((await post({ ...request, projectId: "p2" })).status).toBe(400);
    expect((await post({ ...request, expectedTeamVersion: 0 })).status).toBe(400);
    expect((await post({ ...request, scope: [] })).status).toBe(400);
    expect(mocks.dispatch).not.toHaveBeenCalled();
  });
  it("转发服务器确认的会话及请求路径，按约定返回任务", async () => {
    mocks.dispatch.mockResolvedValue({ id: "run", taskId: "task" });
    const response = await post(request);
    expect(response.status).toBe(201);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.json()).toEqual({ ok: true, result: { id: "run", taskId: "task" } });
    expect(mocks.dispatch).toHaveBeenCalledExactlyOnceWith({ projectId: "p1", userId: "u1" }, request);
  });
});
