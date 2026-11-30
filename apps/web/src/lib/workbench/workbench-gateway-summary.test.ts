import { describe, expect, it, vi, beforeEach } from "vitest";

const mocks = vi.hoisted(() => ({ listGatewayGroups: vi.fn() }));

vi.mock("@humanthread/db", () => ({ listGatewayGroups: mocks.listGatewayGroups }));

import { getWorkbenchGatewaySummary } from "./workbench-gateway-summary";

type Company = { id: string; name: string; logoUrl: string | null; role: "owner" | "admin" | "member" | "viewer"; canManage: boolean };

const company = (id: string, canManage: boolean): Company => ({
  id,
  name: id,
  logoUrl: null,
  role: canManage ? "admin" : "member",
  canManage,
});

function group(overrides: Record<string, unknown> = {}) {
  return {
    id: "a".repeat(32),
    displayName: "主网关",
    status: "ready",
    endpointHints: [],
    configVersion: 1,
    createdAt: "2026-11-01T00:00:00.000Z",
    updatedAt: "2026-11-30T05:00:00.000Z",
    nodes: [{ id: "b".repeat(32), deviceId: "d", fingerprint: "f", endpoint: null, role: "leader", epoch: 1, status: "online", lastSeenAt: null }],
    ...overrides,
  };
}

describe("顶栏网关摘要", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.listGatewayGroups.mockResolvedValue([group()]);
  });

  it("没有可管理公司时不读取任何网关", async () => {
    const summary = await getWorkbenchGatewaySummary({
      companies: [company("company_1", false)],
    });

    expect(summary).toEqual({ totalGroups: 0, abnormalGroups: 0, companies: 0 });
    expect(mocks.listGatewayGroups).not.toHaveBeenCalled();
  });

  it("只统计可管理公司，全部在线时异常数为零", async () => {
    const summary = await getWorkbenchGatewaySummary({
      companies: [company("company_1", true), company("company_2", false)],
    });

    expect(summary).toEqual({ totalGroups: 1, abnormalGroups: 0, companies: 1 });
    expect(mocks.listGatewayGroups).toHaveBeenCalledTimes(1);
    expect(mocks.listGatewayGroups).toHaveBeenCalledWith({ companyId: "company_1" });
  });

  it("节点全离线算异常，并统计到 abnormalGroups", async () => {
    mocks.listGatewayGroups.mockResolvedValue([
      group({ nodes: [{ id: "b".repeat(32), deviceId: "d", fingerprint: "f", endpoint: null, role: "leader", epoch: 1, status: "offline", lastSeenAt: null }] }),
    ]);

    const summary = await getWorkbenchGatewaySummary({ companies: [company("company_1", true)] });

    expect(summary.totalGroups).toBe(1);
    expect(summary.abnormalGroups).toBe(1);
  });

  it("degraded 状态即使有在线节点也算异常", async () => {
    mocks.listGatewayGroups.mockResolvedValue([group({ status: "degraded" })]);

    const summary = await getWorkbenchGatewaySummary({ companies: [company("company_1", true)] });

    expect(summary.abnormalGroups).toBe(1);
  });

  it("单个公司读取失败不抛错，也不会错误地宣称全部在线", async () => {
    mocks.listGatewayGroups.mockImplementation(async ({ companyId }: { companyId: string }) => {
      if (companyId === "company_1") throw new Error("boom");
      return [group()];
    });

    const summary = await getWorkbenchGatewaySummary({
      companies: [company("company_1", true), company("company_2", true)],
    });

    expect(summary.companies).toBe(2);
    expect(summary.totalGroups).toBe(1);
    expect(summary.abnormalGroups).toBeGreaterThanOrEqual(1);
  });

  it("公司并发读取，不串行累加", async () => {
    const order: string[] = [];
    const gate: { release: (() => void) | null } = { release: null };
    mocks.listGatewayGroups.mockImplementation(async ({ companyId }: { companyId: string }) => {
      order.push(`start:${companyId}`);
      if (companyId === "company_1") await new Promise<void>((resolve) => { gate.release = resolve; });
      order.push(`end:${companyId}`);
      return [];
    });

    const pending = getWorkbenchGatewaySummary({
      companies: [company("company_1", true), company("company_2", true)],
    });
    // 第二家必须在第一家完成前已经开始，否则就是串行。
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(order).toContain("end:company_2");
    gate.release?.();
    await pending;
  });
});
