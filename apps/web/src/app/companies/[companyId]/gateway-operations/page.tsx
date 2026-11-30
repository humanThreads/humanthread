import { getWorkbenchShellLoginProps } from "../../../../lib/workbench/workbench-avatar";
import { getWorkbenchCompanyFilters } from "../../../../lib/workbench/workbench-companies";
import { requireWorkbenchSession } from "../../../../lib/workbench/workbench-route-auth";
import {
  getWorkbenchCompanySettingsDetails,
  getWorkbenchSettingsContext,
} from "../../../../lib/workbench/workbench-settings-context";
import { getWorkbenchSelectedSpaceFilter } from "../../../../lib/workbench/workbench-space-filters";
import { CompanySettingsLayout } from "../../../components/company-settings-layout";
import { GatewaySettings } from "../../../components/gateways/gateway-settings";
import { SettingsSection } from "../../../components/settings-form";
import { WorkbenchShell } from "../../../components/workbench-shell";
import { EmptyState, WorkbenchButton } from "../../../components/workbench-ui";

export const dynamic = "force-dynamic";

/**
 * 单家公司的网关运维页。
 *
 * 聚合页 `/gateways` 只读；创建、签发安装命令、主备切换、撤销节点等写操作仍在
 * 这里，沿用既有的 GatewaySettings 与公司侧栏，避免两套写入口。
 */
export default async function CompanyGatewayOperationsPage({
  params,
}: {
  params: Promise<{ companyId: string }>;
}) {
  const { companyId } = await params;
  const { session } = await requireWorkbenchSession(`/companies/${companyId}/gateway-operations`);
  const [settingsContext, details, filters] = await Promise.all([
    getWorkbenchSettingsContext({ userId: session.context.userId }),
    getWorkbenchCompanySettingsDetails({ userId: session.context.userId, companyId }),
    getWorkbenchCompanyFilters({ userId: session.context.userId }),
  ]);
  const selected = getWorkbenchSelectedSpaceFilter({
    filters,
    searchParamValue: companyId,
    cookieValue: undefined,
  });
  const common = {
    activeKey: "settings" as const,
    loginEmail: session.account?.email ?? session.loginEmail,
    spaceLabel: selected.label,
    selectedSpaceKey: selected.key,
    spaceFilters: filters,
    ...getWorkbenchShellLoginProps(session),
  };

  if (!details || !details.context.membership.canManageIntegrations) {
    return <WorkbenchShell
      {...common}
      title="执行网关运维"
      subtitle="执行网关需要公司 owner 或 admin 权限。"
    >
      <SettingsSection title="访问受限">
        <EmptyState title="无权管理执行网关" description="请联系该公司的 owner 或 admin。" />
      </SettingsSection>
    </WorkbenchShell>;
  }

  return <WorkbenchShell
    {...common}
    title={`${details.context.company.name} 执行网关运维`}
    subtitle="在公司内网托管模型、凭证、Worker 和任务执行；平台只保留脱敏状态。"
    actions={<WorkbenchButton href="/gateways" size="small">返回网关总览</WorkbenchButton>}
  >
    <CompanySettingsLayout activeKey="gateways" context={details.context} companies={settingsContext.companies}>
      <GatewaySettings companyId={companyId} />
    </CompanySettingsLayout>
  </WorkbenchShell>;
}
