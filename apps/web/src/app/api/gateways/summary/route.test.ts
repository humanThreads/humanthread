import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  resolveWorkbenchApiActor: vi.fn(),
  getWorkbenchSettingsContext: vi.fn(),
  getWorkbenchGatewaySummary: vi.fn(),
}));

vi.mock("@/lib/workbench/workbench-api-session", () => ({
  resolveWorkbenchApiActor: mocks.resolveWorkbenchApiActor,
}));
vi.mock("@/lib/workbench/workbench-settings-context", () => ({
  getWorkbenchSettingsContext: mocks.getWorkbenchSettingsContext,
}));
vi.mock("@/lib/workbench/workbench-gateway-summary", () => ({
  getWorkbenchGatewaySummary: mocks.getWorkbenchGatewaySummary,
}));

import { GET } from "./route";

function request() {
  return new Request("https://platform.internal/api/gateways/summary");
}

describe("执行网关摘要接口", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.resolveWorkbenchApiActor.mockResolvedValue({ userId: "user_admin", authKind: "web_session", webSessionId: "s" });
    mocks.getWorkbenchSettingsContext.mockResolvedValue({ companies: [{ id: "company_1", canManage: true }] });
    mocks.getWorkbenchGatewaySummary.mockResolvedValue({ totalGroups: 2, abnormalGroups: 1, companies: 1 });
  });

  it("返回当前账号可管理公司的网关摘要，并禁用缓存", async () => {
    const response = await GET(request());
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(body.summary).toEqual({ totalGroups: 2, abnormalGroups: 1, companies: 1 });
    expect(mocks.getWorkbenchGatewaySummary).toHaveBeenCalledWith({
      companies: [{ id: "company_1", canManage: true }],
    });
  });

  it("未登录返回 401，不泄露任何网关信息", async () => {
    mocks.resolveWorkbenchApiActor.mockRejectedValue(new Error("Workbench API authentication required"));

    const response = await GET(request());
    const body = await response.json();

    expect(response.status).toBe(401);
    expect(body.errorCode).toBe("unauthorized");
    expect(mocks.getWorkbenchGatewaySummary).not.toHaveBeenCalled();
  });

  it("后端异常时降级为空摘要，不让导航组件收到 500", async () => {
    mocks.getWorkbenchGatewaySummary.mockRejectedValue(new Error("db down"));

    const response = await GET(request());
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body.summary).toEqual({ totalGroups: 0, abnormalGroups: 0, companies: 0 });
  });
});
