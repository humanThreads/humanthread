/**
 * 执行网关聚合页的纯数据层。
 *
 * 聚合页只读：它把「当前账号可管理的公司」与这些公司下的网关组拼成一个稳定结构，
 * 供服务端直出。这里刻意不做任何 IO，权限过滤依赖调用方传入已鉴权的公司集合，
 * 避免把「是否可管理」的判断散落到渲染层。
 */

/** 只有 canManage 为真的公司才允许进入聚合结果。 */
export interface GatewayOverviewCompany {
  id: string;
  name: string;
  canManage: boolean;
  role?: string;
}

/** 与 `@humanthread/db` 的 GatewayGroupView 保持同构的状态枚举，不新造状态。 */
export type GatewayOverviewStatus = "ready" | "degraded" | "standby" | "blocked_ha";

export interface GatewayOverviewGroup {
  id: string;
  displayName: string;
  status: GatewayOverviewStatus;
  onlineNodes: number;
  totalNodes: number;
  lastSeenAt: string | null;
}

export interface GatewayOverviewCompanyEntry {
  company: GatewayOverviewCompany;
  groups: GatewayOverviewGroup[];
}

export function buildGatewayOverviewGroups(input: {
  companies: readonly GatewayOverviewCompany[];
  groupsByCompany: Readonly<Record<string, readonly GatewayOverviewGroup[]>>;
}): GatewayOverviewCompanyEntry[] {
  return input.companies
    .filter((company) => company.canManage)
    .map((company) => ({
      company,
      groups: [...(input.groupsByCompany[company.id] ?? [])].sort(compareGroups),
    }));
}

/** 在线节点多的排前面；同档按组名，最后按 id，保证与服务端返回顺序无关。 */
function compareGroups(left: GatewayOverviewGroup, right: GatewayOverviewGroup): number {
  if (right.onlineNodes !== left.onlineNodes) return right.onlineNodes - left.onlineNodes;
  const byName = left.displayName.localeCompare(right.displayName, "zh-Hans-CN");
  if (byName !== 0) return byName;
  return left.id.localeCompare(right.id);
}

/**
 * 状态必须「文字 + 色彩」双编码，所以文字由这里单独给出，
 * 且不能只看 status：ready 但所有节点都离线时要表达成没有可用节点。
 */
export function gatewayGroupStatusLabel(group: Pick<GatewayOverviewGroup, "status" | "onlineNodes" | "totalNodes">): string {
  if (group.totalNodes === 0) return "等待节点上线";
  if (group.onlineNodes === 0) return "没有可用节点";
  if (group.status === "standby") return "主备切换中";
  if (group.status === "degraded" || group.status === "blocked_ha") return "降级运行";
  return "节点在线";
}

export type GatewayOverviewTone = "neutral" | "positive" | "warning";

/** 顶栏入口与聚合页头部的整体色调：只有存在异常时才警示。 */
export function gatewayOverviewTone(groups: readonly GatewayOverviewGroup[]): GatewayOverviewTone {
  if (groups.length === 0) return "neutral";
  const healthy = groups.every(
    (group) => group.onlineNodes > 0 && group.status === "ready",
  );
  return healthy ? "positive" : "warning";
}
