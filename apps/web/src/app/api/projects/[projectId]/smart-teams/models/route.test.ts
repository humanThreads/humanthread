import { beforeEach, describe, expect, it, vi } from "vitest";
import { GET } from "./route";

const mocks = vi.hoisted(() => ({ actor: vi.fn(), permission: vi.fn(), listModels: vi.fn() }));
vi.mock("@/lib/workbench/workbench-api-session", () => ({ resolveWorkbenchApiActor: mocks.actor }));
vi.mock("@/lib/orchestration/smart-team-project", () => ({
  resolveSmartTeamPermission: mocks.permission,
}));
vi.mock("@/lib/orchestration/smart-team-models", () => ({ listProjectModelRefs: mocks.listModels }));

const root = "https://example.test/api/projects/project-one/smart-teams/models";
const params = { params: Promise.resolve({ projectId: "project-one" }) };

beforeEach(() => {
  vi.resetAllMocks();
  mocks.actor.mockResolvedValue({ userId: "session-user", authKind: "web_session" });
  mocks.permission.mockResolvedValue("manage");
});

describe("项目可用模型清单", () => {
  it("未登录拒绝", async () => {
    mocks.actor.mockRejectedValueOnce(new Error("Workbench API authentication required"));
    expect((await GET(new Request(root), params)).status).toBe(401);
    expect(mocks.listModels).not.toHaveBeenCalled();
  });

  it("无项目访问权限拒绝", async () => {
    mocks.permission.mockResolvedValue(null);
    expect((await GET(new Request(root), params)).status).toBe(403);
    expect(mocks.listModels).not.toHaveBeenCalled();
  });

  it("只读角色也可以读取模型清单用于展示", async () => {
    mocks.permission.mockResolvedValue("view");
    mocks.listModels.mockResolvedValue(["deepseek-v4.1-flash", "gpt-5.5"]);
    const response = await GET(new Request(root), params);
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      ok: true,
      result: { models: ["deepseek-v4.1-flash", "gpt-5.5"] },
    });
    expect(mocks.listModels).toHaveBeenCalledWith({ projectId: "project-one" });
  });

  it("没有已上报模型时返回空数组而不是报错", async () => {
    mocks.permission.mockResolvedValue("view");
    mocks.listModels.mockResolvedValue([]);
    const response = await GET(new Request(root), params);
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ ok: true, result: { models: [] } });
  });
});
