// @vitest-environment jsdom

import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ProjectExecutionGateway } from "./project-execution-gateway";

const GROUP_ID = "a".repeat(32);
const NODE_ID = "b".repeat(32);

function gatewayGroup(overrides: Record<string, unknown> = {}) {
  return {
    id: GROUP_ID,
    displayName: "上海生产网关",
    status: "ready",
    endpointHints: ["https://gateway.internal"],
    configVersion: 2,
    createdAt: "2026-10-31T00:00:00.000Z",
    updatedAt: "2026-11-01T01:00:00.000Z",
    nodes: [{
      id: NODE_ID,
      deviceId: "gateway-installation-a",
      fingerprint: `sha256:${"c".repeat(64)}`,
      endpoint: "https://gateway.internal",
      role: "leader",
      epoch: 1,
      status: "online",
      lastSeenAt: "2026-11-01T01:00:00.000Z",
    }],
    ...overrides,
  };
}

function response(result: unknown, status = 200) {
  return Response.json(result, { status });
}

describe("ProjectExecutionGateway", () => {
  beforeEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  afterEach(() => {
    cleanup();
  });

  it("binds an unbound project to a healthy gateway", async () => {
    const user = userEvent.setup();
    const fetch = vi.fn()
      .mockResolvedValueOnce(response({ ok: true, result: { binding: null, groups: [gatewayGroup()] } }))
      .mockResolvedValueOnce(response({
        ok: true,
        result: { projectId: "project_1", haGroupId: GROUP_ID, status: "active", configVersion: 1 },
      }))
      .mockResolvedValueOnce(response({
        ok: true,
        result: {
          binding: {
            projectId: "project_1",
            gatewayGroupId: GROUP_ID,
            displayName: "上海生产网关",
            status: "active",
            configVersion: 1,
            updatedAt: "2026-11-01T01:00:00.000Z",
          },
          groups: [gatewayGroup()],
        },
      }));
    vi.stubGlobal("fetch", fetch);

    render(<ProjectExecutionGateway projectId="project_1" canEdit />);

    await user.click(await screen.findByRole("button", { name: "绑定上海生产网关" }));
    expect(await screen.findByText("已绑定")).toBeTruthy();

    expect(fetch).toHaveBeenCalledWith(
      "/api/projects/project_1/execution-gateway",
      expect.objectContaining({
        method: "PUT",
        body: JSON.stringify({ gatewayId: NODE_ID }),
      }),
    );
  });

  it("shows an expired gateway as unavailable and blocks binding until a node checks in", async () => {
    const expired = gatewayGroup({
      status: "degraded",
      nodes: [{ ...gatewayGroup().nodes[0], status: "offline" }],
    });
    vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(response({
      ok: true,
      result: { binding: null, groups: [expired] },
    })));

    render(<ProjectExecutionGateway projectId="project_1" canEdit />);

    expect(await screen.findByText("上海生产网关")).toBeTruthy();
    expect(screen.getByText("降级")).toBeTruthy();
    expect(screen.getByText("0 个在线节点 · 配置版本 2")).toBeTruthy();
    expect(screen.getByRole("button", { name: "绑定上海生产网关" }).hasAttribute("disabled")).toBe(true);
  });

  it("switches the active project gateway while preserving task execution exclusivity", async () => {
    const user = userEvent.setup();
    const backupGroupId = "d".repeat(32);
    const backupNodeId = "e".repeat(32);
    const backup = gatewayGroup({
      id: backupGroupId,
      displayName: "上海备用网关",
      nodes: [{ ...gatewayGroup().nodes[0], id: backupNodeId }],
    });
    const fetch = vi.fn()
      .mockResolvedValueOnce(response({
        ok: true,
        result: {
          binding: {
            projectId: "project_1",
            gatewayGroupId: GROUP_ID,
            displayName: "上海生产网关",
            status: "active",
            configVersion: 2,
            updatedAt: "2026-11-01T01:00:00.000Z",
          },
          groups: [gatewayGroup(), backup],
        },
      }))
      .mockResolvedValueOnce(response({
        ok: true,
        result: { projectId: "project_1", haGroupId: backupGroupId, status: "active", configVersion: 1 },
      }))
      .mockResolvedValueOnce(response({
        ok: true,
        result: {
          binding: {
            projectId: "project_1",
            gatewayGroupId: backupGroupId,
            displayName: "上海备用网关",
            status: "active",
            configVersion: 1,
            updatedAt: "2026-11-01T01:00:00.000Z",
          },
          groups: [gatewayGroup(), backup],
        },
      }));
    vi.stubGlobal("fetch", fetch);

    render(<ProjectExecutionGateway projectId="project_1" canEdit />);

    await user.click(await screen.findByRole("button", { name: "切换到上海备用网关" }));

    expect(await screen.findByText("当前绑定：上海备用网关")).toBeTruthy();
    expect(fetch).toHaveBeenNthCalledWith(
      2,
      "/api/projects/project_1/execution-gateway",
      expect.objectContaining({ body: JSON.stringify({ gatewayId: backupNodeId }) }),
    );
  });

  it("keeps the current binding when an active task prevents unbinding", async () => {
    const user = userEvent.setup();
    const fetch = vi.fn()
      .mockResolvedValueOnce(response({
        ok: true,
        result: {
          binding: {
            projectId: "project_1",
            gatewayGroupId: GROUP_ID,
            displayName: "上海生产网关",
            status: "active",
            configVersion: 2,
            updatedAt: "2026-11-01T01:00:00.000Z",
          },
          groups: [gatewayGroup()],
        },
      }))
      .mockResolvedValueOnce(response({
        ok: false,
        code: "gateway_project_has_active_tasks",
        error: "项目仍有执行中的任务，暂不能切换或解绑执行网关。",
      }, 409));
    vi.stubGlobal("fetch", fetch);

    render(<ProjectExecutionGateway projectId="project_1" canEdit />);

    await user.click(await screen.findByRole("button", { name: "解绑执行网关" }));

    expect((await screen.findByRole("alert")).textContent).toContain("执行中的任务");
    expect(screen.getByText("当前绑定：上海生产网关")).toBeTruthy();
  });

  it("shows the company gateway maintenance link when no gateway exists", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(response({ ok: true, result: { binding: null, groups: [] } })));

    render(<ProjectExecutionGateway projectId="project_1" companyId="company_1" canEdit />);

    expect(await screen.findByText("暂无可用执行网关")).toBeTruthy();
    // 旧 /companies/:id/gateways 现在只做重定向；写操作入口直连运维页。
    expect(screen.getByRole("link", { name: "管理执行网关" }).getAttribute("href"))
      .toBe("/companies/company_1/gateway-operations");
  });

  it("opens the bound gateway directly at the current project's credentials and model sites", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(response({
      ok: true,
      result: {
        binding: {
          projectId: "project_1",
          gatewayGroupId: GROUP_ID,
          displayName: "上海生产网关",
          status: "active",
          configVersion: 2,
          updatedAt: "2026-11-01T01:00:00.000Z",
        },
        groups: [gatewayGroup()],
      },
    })));

    render(<ProjectExecutionGateway projectId="project_1" companyId="company_1" canEdit />);

    expect((await screen.findByRole("link", { name: "管理凭证与模型站点" })).getAttribute("href"))
      .toBe(`/api/companies/company_1/gateway-groups/launch?groupId=${GROUP_ID}&projectId=project_1`);
  });

  it("renders the current binding read-only for members without management permission", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(response({
      ok: true,
      result: {
        binding: {
          projectId: "project_1",
          gatewayGroupId: GROUP_ID,
          displayName: "上海生产网关",
          status: "active",
          configVersion: 2,
          updatedAt: "2026-11-01T01:00:00.000Z",
        },
        groups: [gatewayGroup()],
      },
    })));

    render(<ProjectExecutionGateway projectId="project_1" canEdit={false} />);

    expect(await screen.findByText("当前绑定：上海生产网关")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "解绑执行网关" })).toBeNull();
  });
});
