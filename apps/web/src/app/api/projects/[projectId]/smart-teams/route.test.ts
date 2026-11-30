import { beforeEach, describe, expect, it, vi } from "vitest";
import { SmartTeamManagementError } from "@humanthread/orchestration-core";
import { GET, POST } from "./route";

const mocks = vi.hoisted(() => ({ actor: vi.fn(), permission: vi.fn(), list: vi.fn(), get: vi.fn(), create: vi.fn(), save: vi.fn(), preview: vi.fn(), publish: vi.fn(), memberOptions: vi.fn() }));
vi.mock("@/lib/workbench/workbench-api-session", () => ({ resolveWorkbenchApiActor: mocks.actor }));
vi.mock("@/lib/orchestration/smart-team-project", () => ({
  resolveSmartTeamPermission: mocks.permission,
  smartTeamProjectService: {
    list: mocks.list, get: mocks.get, create: mocks.create, save: mocks.save, preview: mocks.preview, publish: mocks.publish, memberOptions: mocks.memberOptions,
  },
}));
const root = "https://example.test/api/projects/project-one/smart-teams";
const params = { params: Promise.resolve({ projectId: "project-one" }) };
const teamId = "f".repeat(32);
const serverActor = { projectId: "project-one", userId: "session-user" };
function post(body: unknown, headers: HeadersInit = {}) {
  return POST(new Request(root, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) }), params);
}
beforeEach(() => {
  vi.resetAllMocks();
  mocks.actor.mockResolvedValue({ userId: "session-user", authKind: "web_session" });
  mocks.permission.mockResolvedValue("manage");
});

describe("项目智能团队接口", () => {
  it("匿名读写拒绝，跨站写拒绝", async () => {
    mocks.actor.mockRejectedValueOnce(new Error("Workbench API authentication required"));
    expect((await GET(new Request(root), params)).status).toBe(401);
    expect((await post({ action: "create", name: "团队" }, { "sec-fetch-site": "cross-site" })).status).toBe(403);
    expect(mocks.list).not.toHaveBeenCalled();
    expect(mocks.create).not.toHaveBeenCalled();
  });
  it("内网代理重写请求 URL 时保留浏览器同源请求，拒绝同站跨源", async () => {
    mocks.create.mockResolvedValue({ id: teamId });
    expect((await post({ action: "create", templateId: "saas" }, { origin: "https://internal.example.test", "sec-fetch-site": "same-origin" })).status).toBe(201);
    expect((await post({ action: "create", templateId: "saas" }, { origin: "https://sibling.example.test", "sec-fetch-site": "same-site" })).status).toBe(403);
    expect(mocks.create).toHaveBeenCalledTimes(1);
  });
  it("目录返回实际管理权限、模板；禁止无效查询与未授权读取", async () => {
    mocks.permission.mockResolvedValueOnce("read");
    mocks.list.mockResolvedValue([teamId]);
    const response = await GET(new Request(root), params);
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.json()).toMatchObject({ ok: true, result: { mayManage: false, teams: [teamId], templates: expect.arrayContaining([expect.objectContaining({ id: "saas" })]) } });
    expect(mocks.list).toHaveBeenCalledWith(serverActor);
    expect((await GET(new Request(`${root}?teamId=invalid`), params)).status).toBe(400);
    mocks.permission.mockResolvedValueOnce(null);
    expect((await GET(new Request(root), params)).status).toBe(403);
  });
  it("POST 只信任路径和会话中的项目与成员身份，并正确映射冲突", async () => {
    expect((await post({ action: "create", projectId: "outside", name: "团队" })).status).toBe(400);
    expect(mocks.create).not.toHaveBeenCalled();
    mocks.create.mockResolvedValue({ id: teamId });
    expect((await post({ action: "create", templateId: "saas" })).status).toBe(201);
    expect(mocks.create).toHaveBeenCalledWith(serverActor, { templateId: "saas" });
    mocks.publish.mockRejectedValue(new SmartTeamManagementError("stale_revision"));
    const res = await post({ action: "publish", teamId, expectedRevision: 3 });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ ok: false, code: "stale_revision" });
    expect(mocks.publish).toHaveBeenCalledWith(serverActor, teamId, 3);
  });
  it("校验错误保留节点细节，内部异常不回显", async () => {
    mocks.publish.mockRejectedValueOnce(new SmartTeamManagementError("invalid_definition", [{ code: "missing_approver", stepKey: "approve" }]));
    const response = await post({ action: "publish", teamId, expectedRevision: 3 });
    expect(response.status).toBe(422);
    expect(await response.json()).toMatchObject({ issues: [{ code: "missing_approver", stepKey: "approve" }] });
    mocks.publish.mockRejectedValueOnce(new Error("private_db_failure"));
    const internal = await post({ action: "publish", teamId, expectedRevision: 3 });
    expect(internal.status).toBe(500);
    expect(await internal.text()).not.toContain("private_db_failure");
  });
});
