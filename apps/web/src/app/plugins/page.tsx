import { getPluginPackageVersionCatalog, listCompanyAutomations, listMarketplaceAudit, listMarketplacePlugins, listPluginInstallations, listPluginTrustRoots } from "@humanthread/db";
import { CalendarClock, Puzzle, Store } from "lucide-react";
import Link from "next/link";

import { getWorkbenchShellLoginProps } from "../../lib/workbench/workbench-avatar";
import { getWorkbenchCompanyFilters } from "../../lib/workbench/workbench-companies";
import { requireWorkbenchIdentity } from "../../lib/workbench/workbench-route-auth";
import { getWorkbenchCompanySettingsDetails, getWorkbenchSettingsContext } from "../../lib/workbench/workbench-settings-context";
import {
  PROJECT_SPACE_SEARCH_PARAM,
  WORKBENCH_SPACE_COOKIE,
  getSingleWorkbenchSearchParam,
  getWorkbenchSelectedSpaceFilter,
  type WorkbenchSearchParams,
} from "../../lib/workbench/workbench-space-filters";
import { AutomationConsole } from "../components/automation/automation-console";
import { PluginDiscovery } from "../components/marketplace/plugin-discovery";
import { PluginTrustRoots } from "../components/plugins/plugin-trust-roots";
import { PluginConsole } from "../components/plugins/plugin-console";
import { EmptyState } from "../components/workbench-ui";
import { WorkbenchShell } from "../components/workbench-shell";

const EXTENSION_TABS = [
  { key: "installed", label: "已安装插件", icon: <Puzzle size={14} aria-hidden="true" /> },
  { key: "market", label: "插件市场", icon: <Store size={14} aria-hidden="true" /> },
  { key: "automation", label: "Automation", icon: <CalendarClock size={14} aria-hidden="true" /> },
] as const;

export const dynamic = "force-dynamic";

export default async function PluginsHubPage({ searchParams }: { searchParams?: Promise<WorkbenchSearchParams> }) {
  const raw = await searchParams ?? {};
  const { session, cookieStore } = await requireWorkbenchIdentity("/plugins");
  const [filters, settingsContext] = await Promise.all([
    getWorkbenchCompanyFilters({ userId: session.context.userId }),
    getWorkbenchSettingsContext({ userId: session.context.userId }),
  ]);
  const selected = getWorkbenchSelectedSpaceFilter({
    filters,
    searchParamValue: getSingleWorkbenchSearchParam(raw, PROJECT_SPACE_SEARCH_PARAM),
    cookieValue: cookieStore.get(WORKBENCH_SPACE_COOKIE)?.value,
  });
  const tab = raw.tab === "market" ? "market" : raw.tab === "automation" ? "automation" : "installed";
  const companyId = selected.companyId;
  const details = companyId ? await getWorkbenchCompanySettingsDetails({ userId: session.context.userId, companyId }) : null;
  const canManage = details?.context.membership.canManageIntegrations === true;

  let installations: Awaited<ReturnType<typeof listPluginInstallations>> = [];
  let catalog: Awaited<ReturnType<typeof getPluginPackageVersionCatalog>> = [];
  let plugins: Awaited<ReturnType<typeof listMarketplacePlugins>> = [];
  let automations: Awaited<ReturnType<typeof listCompanyAutomations>> = [];
  let marketAudit: Awaited<ReturnType<typeof listMarketplaceAudit>> = [];
  let trustRoots: Awaited<ReturnType<typeof listPluginTrustRoots>> = [];
  let pluginsBackend: "connected" | "pending" = "connected";
  let automationsBackend: "connected" | "pending" = "connected";
  if (companyId && details) {
    const [installResult, catalogResult, pluginResult, automationResult] = await Promise.allSettled([
      listPluginInstallations({ companyId, userId: session.context.userId }),
      getPluginPackageVersionCatalog({ companyId }),
      listMarketplacePlugins({ companyId }),
      listCompanyAutomations({ companyId }),
    ]);
    installations = installResult.status === "fulfilled" ? installResult.value : [];
    catalog = catalogResult.status === "fulfilled" ? catalogResult.value : [];
    plugins = pluginResult.status === "fulfilled" ? pluginResult.value : [];
    automations = automationResult.status === "fulfilled" ? automationResult.value : [];
    pluginsBackend = pluginResult.status === "fulfilled" ? "connected" : "pending";
    automationsBackend = automationResult.status === "fulfilled" ? "connected" : "pending";
    if (settingsContext.isSiteAdmin) marketAudit = await listMarketplaceAudit({}).catch(() => []);
    // 信任根是第三方上架的前提：没有界面开发者无法自助登记公钥。
    trustRoots = await listPluginTrustRoots({ companyId }).catch(() => []);
  }

  const query = (nextTab: string) => {
    const params = new URLSearchParams();
    if (selected.key !== "all") params.set(PROJECT_SPACE_SEARCH_PARAM, selected.key);
    if (nextTab !== "installed") params.set("tab", nextTab);
    const search = params.toString();
    return search ? `/plugins?${search}` : "/plugins";
  };

  return <WorkbenchShell
    activeKey="plugins"
    title="扩展中心"
    subtitle="按当前空间选择公司；插件安装、插件市场与 Automation 都在这里。"
    loginEmail={session.account?.email ?? session.loginEmail}
    spaceLabel={selected.label}
    selectedSpaceKey={selected.key}
    spaceFilters={filters}
    {...getWorkbenchShellLoginProps(session)}
  >
    <section className="dashboard-project-detail-page h-full min-h-0 overflow-y-auto space-y-4">
      <nav className="plugin-tabs" aria-label="扩展中心分区">
        {EXTENSION_TABS.map((entry) => (
          <Link
            key={entry.key}
            className={tab === entry.key ? "plugin-tabs__item is-active" : "plugin-tabs__item"}
            aria-current={tab === entry.key ? "page" : undefined}
            href={query(entry.key)}
          >
            {entry.icon}
            <span>{entry.label}</span>
          </Link>
        ))}
      </nav>

      {!companyId || !details ? (
        <EmptyState title="请选择一个公司空间" description="用顶部空间选择器切换公司；个人空间或“全部”不承载公司插件与 Automation。" />
      ) : tab === "market" ? (
        <PluginDiscovery backend={pluginsBackend} plugins={plugins} siteAdmin={settingsContext.isSiteAdmin} audit={marketAudit} />
      ) : tab === "automation" ? (
        <AutomationConsole backend={automationsBackend} automations={automations} canManage={canManage} companyId={companyId} />
      ) : (
        <>
        <PluginTrustRoots companyId={companyId} canManage={canManage} roots={trustRoots} />
        <PluginConsole
          companyId={companyId}
          canManage={canManage}
          installations={installations}
          catalog={catalog.map((entry) => ({ id: entry.id, packageId: entry.packageId, version: entry.version, displayName: entry.displayName, digest: entry.digest }))}
        />
        </>
      )}
    </section>
  </WorkbenchShell>;
}
