import { redirect } from "next/navigation";
import { getWorkbenchShellLoginProps } from "../../../lib/workbench/workbench-avatar";
import { getWorkbenchCompanyFilters } from "../../../lib/workbench/workbench-companies";
import { requireWorkbenchSession } from "../../../lib/workbench/workbench-route-auth";
import { getWorkbenchSettingsContext } from "../../../lib/workbench/workbench-settings-context";
import { getWorkbenchSelectedSpaceFilter } from "../../../lib/workbench/workbench-space-filters";
import { getWorkbenchSiteSettings } from "../../../lib/workbench/workbench-site-settings";
import { getSingleWorkbenchSearchParam, type WorkbenchSearchParams } from "../../../lib/workbench/workbench-space-filters";
import { SettingsSection } from "../../components/settings-form";
import { SettingsLayout } from "../../components/settings-layout";
import { WorkbenchShell } from "../../components/workbench-shell";
import { SiteSettingsForm } from "./site-settings-form";
import { StorageSettingsForm } from "./storage-settings-form";
import { getStorageSettings } from "../../../lib/storage/storage-settings";
import { listWorkerImageCatalog } from "@humanthread/db";
import { WorkerImageCatalogForm } from "./worker-image-catalog-form";
import { updateWorkerImageCatalogAction } from "../../workbench/actions";
import { AdminSettingsTabs, type AdminSettingsTab } from "./admin-settings-tabs";
import { GatewayReleaseForm } from "./gateway-release-form";
import { getGatewayReleaseConfig } from "../../../lib/local-gateway/release-config";

export const dynamic = "force-dynamic";

function resolveAdminSettingsTab(value: string | undefined): AdminSettingsTab {
  return value === "storage" || value === "worker-images" || value === "gateway-release" ? value : "site";
}

export default async function AdminSettingsPage({ searchParams }: { searchParams?: Promise<WorkbenchSearchParams> } = {}) {
  const { session } = await requireWorkbenchSession("/settings/admin");

  if (!session.account?.isSiteAdmin) {
    redirect("/settings");
  }

  const rawSearchParams = await searchParams;
  const activeTab = resolveAdminSettingsTab(getSingleWorkbenchSearchParam(rawSearchParams, "tab"));
  const [settingsContext, siteSettings, storageSettings, companyFilters, imageSources, gatewayRelease] = await Promise.all([
    getWorkbenchSettingsContext({ userId: session.context.userId }),
    getWorkbenchSiteSettings(),
    getStorageSettings(),
    getWorkbenchCompanyFilters({ userId: session.context.userId }),
    listWorkerImageCatalog({ scope: { ownerType: "platform", companyId: null } }),
    getGatewayReleaseConfig(),
  ]);
  const selectedSpace = getWorkbenchSelectedSpaceFilter({
    filters: companyFilters,
    searchParamValue: undefined,
    cookieValue: undefined,
  });

  return (
    <WorkbenchShell
      activeKey="settings"
      title="设置"
      loginEmail={session.account?.email ?? session.loginEmail}
      spaceLabel={selectedSpace.label}
      selectedSpaceKey={selectedSpace.key}
      spaceFilters={companyFilters}
      {...getWorkbenchShellLoginProps(session)}
    >
      <SettingsLayout activeKey="admin" context={settingsContext}>
        <>
          <AdminSettingsTabs activeTab={activeTab} />
          {activeTab === "site" ? <SettingsSection title="站点域名" description="该地址用于 MCP 入口和 Agent 默认 API 地址，仅 site admin 可以修改。">
            <SiteSettingsForm initialSiteBaseUrl={siteSettings.siteBaseUrl} mcpUrl={siteSettings.mcpUrl} />
          </SettingsSection> : null}
          {activeTab === "storage" ? <SettingsSection title="文件存储" description="任务附件、文档附件和验收证据统一使用此配置；凭据只填写 Secret 引用，不写入业务数据。">
            <StorageSettingsForm initial={storageSettings} />
          </SettingsSection> : null}
          {activeTab === "worker-images" ? <SettingsSection title="平台 Worker 镜像目录" description="站点管理员维护执行网关可使用的镜像来源与不可变版本；项目和个人不再单独维护 Worker 镜像。">
            <WorkerImageCatalogForm sources={imageSources.map((source) => ({ id: source.id, name: source.name, repository: source.repository, status: source.status, versions: source.versions.map((version) => ({ id: version.id, tag: version.tag, digest: version.digest, status: version.status })) }))} action={updateWorkerImageCatalogAction} />
          </SettingsSection> : null}
          {activeTab === "gateway-release" ? <SettingsSection title="网关安装镜像" description="站点管理员发布公司本地网关的唯一安装来源；公司管理员只使用不可变引用生成安装命令。">
            <GatewayReleaseForm initial={gatewayRelease} />
          </SettingsSection> : null}
        </>
      </SettingsLayout>
    </WorkbenchShell>
  );
}
