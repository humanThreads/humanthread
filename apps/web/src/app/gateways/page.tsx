import { RadioTower } from "lucide-react";

import { getWorkbenchShellLoginProps } from "../../lib/workbench/workbench-avatar";
import { getWorkbenchCompanyFilters } from "../../lib/workbench/workbench-companies";
import { requireWorkbenchSession } from "../../lib/workbench/workbench-route-auth";
import { getWorkbenchSelectedSpaceFilter } from "../../lib/workbench/workbench-space-filters";
import { getWorkbenchSettingsContext } from "../../lib/workbench/workbench-settings-context";
import { listGatewayGroups } from "@humanthread/db";

import {
  buildGatewayOverviewGroups,
  gatewayGroupStatusLabel,
  type GatewayOverviewCompanyEntry,
  type GatewayOverviewGroup,
} from "../components/gateways/gateway-overview";
import { SettingsSection } from "../components/settings-form";
import { WorkbenchShell } from "../components/workbench-shell";
import { EmptyState, StatusPill, WorkbenchButton } from "../components/workbench-ui";

export const dynamic = "force-dynamic";

/** 导航、顶栏入口与旧链接重定向共用同一路径，避免三处各写一份。 */
export const GATEWAY_OVERVIEW_PATH = "/gateways";

interface GatewaysOverviewPageProps {
  searchParams?: Promise<Record<string, string | string[] | undefined>>;
}

function firstParam(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

function toOverviewGroup(group: Awaited<ReturnType<typeof listGatewayGroups>>[number]): GatewayOverviewGroup {
  return {
    id: group.id,
    displayName: group.displayName,
    status: group.status,
    onlineNodes: group.nodes.filter((node) => node.status === "online").length,
    totalNodes: group.nodes.length,
    lastSeenAt: group.nodes
      .map((node) => node.lastSeenAt)
      .filter((value): value is string => typeof value === "string")
      .sort()
      .at(-1) ?? null,
  };
}

function formatLastSeen(value: string | null): string {
  if (!value) return "尚未上报心跳";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "尚未上报心跳";
  const minutes = Math.max(0, Math.round((Date.now() - date.getTime()) / 60_000));
  if (minutes < 1) return "刚刚心跳";
  if (minutes < 60) return `${minutes} 分钟前心跳`;
  const hours = Math.round(minutes / 60);
  return hours < 24 ? `${hours} 小时前心跳` : `${Math.round(hours / 24)} 天前心跳`;
}

/** 单公司运维页路径：聚合页只读，写操作统一收敛到这里。 */
export function companyOperationsPath(companyId: string): string {
  return `/companies/${encodeURIComponent(companyId)}/gateway-operations`;
}

function statusTone(status: GatewayOverviewGroup): "success" | "warning" | "danger" | "default" {
  if (status.totalNodes === 0) return "default";
  if (status.onlineNodes === 0) return "danger";
  if (status.status === "ready") return "success";
  return "warning";
}

/**
 * 逐公司读取网关组。可管理公司之间并发，且任一公司失败只影响自己那一块，
 * 不能因为一个公司的网关查询异常就让整页 500。
 */
async function loadGroupsByCompany(companyIds: readonly string[]): Promise<{
  groupsByCompany: Record<string, GatewayOverviewGroup[]>;
  failedCompanyIds: string[];
  batchFailed: boolean;
}> {
  const settled = await Promise.all(companyIds.map(async (companyId) => {
    try {
      const groups = await listGatewayGroups({ companyId });
      return { companyId, groups: groups.map(toOverviewGroup), failed: false };
    } catch {
      return { companyId, groups: [] as GatewayOverviewGroup[], failed: true };
    }
  }));

  const groupsByCompany: Record<string, GatewayOverviewGroup[]> = {};
  const failedCompanyIds: string[] = [];
  for (const entry of settled) {
    groupsByCompany[entry.companyId] = entry.groups;
    if (entry.failed) failedCompanyIds.push(entry.companyId);
  }
  return { groupsByCompany, failedCompanyIds, batchFailed: false };
}

export default async function GatewaysOverviewPage({
  searchParams,
}: GatewaysOverviewPageProps = {}) {
  const resolvedSearchParams = await searchParams;
  const { session } = await requireWorkbenchSession(GATEWAY_OVERVIEW_PATH);
  const [settingsContext, filters] = await Promise.all([
    getWorkbenchSettingsContext({ userId: session.context.userId }),
    getWorkbenchCompanyFilters({ userId: session.context.userId }),
  ]);

  const requestedCompanyId = firstParam(resolvedSearchParams?.company)?.trim();
  const manageable = settingsContext.companies.filter(
    (company) => company.canManage && (!requestedCompanyId || company.id === requestedCompanyId),
  );
  const selected = getWorkbenchSelectedSpaceFilter({
    filters,
    searchParamValue: requestedCompanyId,
    cookieValue: undefined,
  });

  const { groupsByCompany, failedCompanyIds } = await loadGroupsByCompany(
    manageable.map((company) => company.id),
  );
  const entries = buildGatewayOverviewGroups({ companies: manageable, groupsByCompany });
  const allGroups = entries.flatMap((entry) => entry.groups);

  const common = {
    activeKey: "settings" as const,
    title: "执行网关",
    subtitle: "在公司内网托管模型、凭证、Worker 和任务执行；平台只保留脱敏状态。",
    loginEmail: session.account?.email ?? session.loginEmail,
    spaceLabel: selected.label,
    selectedSpaceKey: selected.key,
    spaceFilters: filters,
    ...getWorkbenchShellLoginProps(session),
  };

  if (settingsContext.companies.every((company) => !company.canManage)) {
    return <WorkbenchShell {...common}>
      <SettingsSection title="访问受限">
        <EmptyState
          title="无权管理执行网关"
          description="执行网关需要公司 owner 或 admin 权限；请联系所在公司的管理员。"
        />
      </SettingsSection>
    </WorkbenchShell>;
  }

  return <WorkbenchShell {...common}>
    <SettingsSection
      title="可管理的执行网关"
      description="只列出当前账号作为 owner 或 admin 的公司；状态每 90 秒无心跳即视为离线。"
      action={<StatusPill tone={allGroups.length === 0 ? "default" : allGroups.every((group) => group.onlineNodes > 0) ? "success" : "warning"}>
        {allGroups.length === 0 ? "尚无网关" : `${allGroups.length} 组网关`}
      </StatusPill>}
    >
      {entries.length === 0 ? <EmptyState
        title="没有可显示的公司"
        description={requestedCompanyId ? "指定公司不存在，或当前账号不是该公司的 owner / admin。" : "当前账号尚未加入可管理的公司。"}
      /> : <div className="dashboard-settings-list" data-gateway-overview="">
        {entries.map((entry) => <CompanyGatewayBlock
          key={entry.company.id}
          entry={entry}
          readFailed={failedCompanyIds.includes(entry.company.id)}
        />)}
      </div>}
    </SettingsSection>
  </WorkbenchShell>;
}

function CompanyGatewayBlock({
  entry,
  readFailed,
}: {
  entry: GatewayOverviewCompanyEntry;
  readFailed: boolean;
}) {
  return <section data-gateway-company={entry.company.id}>
    <header className="mb-2 flex flex-wrap items-center justify-between gap-2">
      <strong>{entry.company.name}</strong>
      <WorkbenchButton href={companyOperationsPath(entry.company.id)} size="small">
        公司网关运维
      </WorkbenchButton>
    </header>

    {readFailed ? <p role="alert" className="mb-3 rounded-md border border-[#bf8700] bg-[#fff8c5] px-3 py-2 text-xs text-[#7d4e00]">
      网关状态暂时无法读取，请稍后刷新；这不影响其他公司的网关。
    </p> : null}

    {entry.groups.length === 0 ? <div className="dashboard-empty">
      <strong>{readFailed ? "读取失败" : "还没有执行网关"}</strong>
      <small>{readFailed ? "稍后刷新即可重试。" : "创建安装命令并完成节点上线后，这里会显示网关状态。"}</small>
      {readFailed ? null : <WorkbenchButton
        href={companyOperationsPath(entry.company.id)}
        size="small"
        variant="primary"
      >
        创建执行网关
      </WorkbenchButton>}
    </div> : <div className="dashboard-settings-list">
      {entry.groups.map((group) => <div
        key={group.id}
        className="dashboard-settings-row"
        data-gateway-overview-group={group.id}
      >
        <span className="dashboard-settings-row__icon"><RadioTower size={16} aria-hidden="true" /></span>
        <span className="dashboard-settings-row__body">
          <strong>{group.displayName}</strong>
          <small>
            {gatewayGroupStatusLabel(group)} · 在线节点 {group.onlineNodes}/{group.totalNodes} · {formatLastSeen(group.lastSeenAt)}
          </small>
        </span>
        <span className="dashboard-settings-row__actions">
          <StatusPill tone={statusTone(group)}>{gatewayGroupStatusLabel(group)}</StatusPill>
          {group.onlineNodes > 0 ? <WorkbenchButton
            href={`/api/companies/${encodeURIComponent(entry.company.id)}/gateway-groups/launch?groupId=${encodeURIComponent(group.id)}`}
            target="_blank"
            rel="noreferrer"
            size="small"
            variant="primary"
          >
            打开网关
          </WorkbenchButton> : null}
        </span>
      </div>)}
    </div>}
  </section>;
}
