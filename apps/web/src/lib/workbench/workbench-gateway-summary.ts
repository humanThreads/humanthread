import { listGatewayGroups } from "@humanthread/db";

import type { GatewayOverviewGroup } from "../../app/components/gateways/gateway-overview";
import type { WorkbenchGatewaySummary } from "../../app/components/workbench-gateway-entry";
import type { WorkbenchSettingsContext } from "./workbench-settings-context";

/**
 * 顶栏摘要只做一件事：告诉用户「有没有网关、有没有异常」。
 *
 * 约束：
 * 1. 只读取 canManage 为真的公司，权限判断不在渲染层重复实现；
 * 2. 公司之间并发读取，任何一家失败都只由它自己承担，不能拖垮整个页面；
 * 3. 失败不计入异常组数（未知不等于异常），但仍要计入该公司，避免错误地显示「全部在线」。
 */
export async function getWorkbenchGatewaySummary(input: {
  companies: WorkbenchSettingsContext["companies"];
}): Promise<WorkbenchGatewaySummary> {
  const manageable = input.companies.filter((company) => company.canManage);
  if (manageable.length === 0) {
    return { totalGroups: 0, abnormalGroups: 0, companies: 0 };
  }

  const settled = await Promise.all(manageable.map(async (company) => {
    try {
      const groups = await listGatewayGroups({ companyId: company.id });
      return { ok: true as const, groups: groups.map(toOverview) };
    } catch {
      return { ok: false as const, groups: [] as GatewayOverviewGroup[] };
    }
  }));

  const groups = settled.flatMap((entry) => entry.groups);
  const abnormalGroups = groups.filter(isAbnormal).length;
  // 读取失败的公司按「未知」处理：只要不是全部成功，就不要对外宣称全部在线。
  const anyFailed = settled.some((entry) => !entry.ok);
  return {
    totalGroups: groups.length,
    abnormalGroups: anyFailed ? Math.max(abnormalGroups, 1) : abnormalGroups,
    companies: manageable.length,
  };
}

function toOverview(group: Awaited<ReturnType<typeof listGatewayGroups>>[number]): GatewayOverviewGroup {
  return {
    id: group.id,
    displayName: group.displayName,
    status: group.status,
    onlineNodes: group.nodes.filter((node) => node.status === "online").length,
    totalNodes: group.nodes.length,
    lastSeenAt: null,
  };
}

function isAbnormal(group: GatewayOverviewGroup): boolean {
  return group.onlineNodes === 0 || group.status !== "ready";
}
