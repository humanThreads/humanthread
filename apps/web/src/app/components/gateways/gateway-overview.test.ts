import { describe, expect, it } from "vitest";

import {
  buildGatewayOverviewGroups,
  gatewayGroupStatusLabel,
  gatewayOverviewTone,
  type GatewayOverviewCompany,
  type GatewayOverviewGroup,
} from "./gateway-overview";

const company = (overrides: Partial<GatewayOverviewCompany> = {}): GatewayOverviewCompany => ({
  id: "company_1",
  name: "HumanThread",
  canManage: true,
  ...overrides,
});

function group(overrides: Partial<GatewayOverviewGroup> = {}): GatewayOverviewGroup {
  return {
    id: "a".repeat(32),
    displayName: "上海办公室主网关",
    status: "ready",
    onlineNodes: 1,
    totalNodes: 1,
    lastSeenAt: "2026-11-30T05:00:00.000Z",
    ...overrides,
  };
}

describe("执行网关聚合页分组", () => {
  it("只保留可管理公司，非管理员公司不进入聚合结果", () => {
    const result = buildGatewayOverviewGroups({
      companies: [
        company({ id: "company_1", name: "HumanThread", canManage: true }),
        company({ id: "company_2", name: "Delivery Lab", canManage: false, role: "member" }),
      ],
      groupsByCompany: {
        company_1: [group()],
        company_2: [group({ displayName: "不应出现" })],
      },
    });

    expect(result.map((entry) => entry.company.id)).toEqual(["company_1"]);
    expect(JSON.stringify(result)).not.toContain("不应出现");
  });

  it("没有任何可管理公司时返回空列表，而不是回退到全部公司", () => {
    const result = buildGatewayOverviewGroups({
      companies: [company({ canManage: false, role: "viewer" })],
      groupsByCompany: {},
    });

    expect(result).toEqual([]);
  });

  it("保留可管理但没有网关组的公司，便于引导创建", () => {
    const result = buildGatewayOverviewGroups({
      companies: [company()],
      groupsByCompany: {},
    });

    expect(result).toHaveLength(1);
    expect(result[0]?.groups).toEqual([]);
  });

  it("按在线节点数优先、组名次之稳定排序，不依赖输入顺序", () => {
    const result = buildGatewayOverviewGroups({
      companies: [company()],
      groupsByCompany: {
        company_1: [
          group({ id: "1".repeat(32), displayName: "B 组", onlineNodes: 0, status: "degraded" }),
          group({ id: "2".repeat(32), displayName: "A 组", onlineNodes: 2, totalNodes: 2 }),
          group({ id: "3".repeat(32), displayName: "C 组", onlineNodes: 0, status: "blocked_ha" }),
        ],
      },
    });

    expect(result[0]?.groups.map((entry) => entry.displayName)).toEqual(["A 组", "B 组", "C 组"]);
  });
});

describe("执行网关状态表达", () => {
  it("用文字而非仅靠颜色表达四种状态", () => {
    expect(gatewayGroupStatusLabel({ status: "ready", onlineNodes: 1, totalNodes: 1 })).toBe("节点在线");
    expect(gatewayGroupStatusLabel({ status: "standby", onlineNodes: 1, totalNodes: 2 })).toBe("主备切换中");
    expect(gatewayGroupStatusLabel({ status: "degraded", onlineNodes: 1, totalNodes: 2 })).toBe("降级运行");
    expect(gatewayGroupStatusLabel({ status: "blocked_ha", onlineNodes: 0, totalNodes: 2 })).toBe("没有可用节点");
  });

  it("组状态是 ready 但没有在线节点时仍按无可用节点表达", () => {
    expect(gatewayGroupStatusLabel({ status: "ready", onlineNodes: 0, totalNodes: 2 })).toBe("没有可用节点");
  });

  it("没有任何节点时给出等待上线，而不是节点离线", () => {
    expect(gatewayGroupStatusLabel({ status: "ready", onlineNodes: 0, totalNodes: 0 })).toBe("等待节点上线");
  });

  it("整体色调只在存在异常时才警示", () => {
    expect(gatewayOverviewTone([])).toBe("neutral");
    expect(gatewayOverviewTone([group()])).toBe("positive");
    expect(gatewayOverviewTone([group({ status: "degraded", onlineNodes: 0 })])).toBe("warning");
    expect(gatewayOverviewTone([group({ status: "blocked_ha", onlineNodes: 0 })])).toBe("warning");
    expect(gatewayOverviewTone([group({ status: "ready", onlineNodes: 0, totalNodes: 2 })])).toBe("warning");
  });
});
