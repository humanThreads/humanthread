import Link from "next/link";
import { notFound } from "next/navigation";
import { getWorkbenchShellLoginProps } from "../../../../lib/workbench/workbench-avatar";
import { getWorkbenchCompanyFilters } from "../../../../lib/workbench/workbench-companies";
import { readProjectLoopSettings } from "../../../../lib/orchestration/loop-product-read-model";
import { getProjectHubView, getWorkbenchProjects } from "../../../../lib/workbench/workbench-projects";
import { requireWorkbenchSession } from "../../../../lib/workbench/workbench-route-auth";
import { getSingleWorkbenchSearchParam, getWorkbenchSelectedSpaceFilter, PROJECT_SPACE_SEARCH_PARAM, WORKBENCH_SPACE_COOKIE, type WorkbenchSearchParams } from "../../../../lib/workbench/workbench-space-filters";
import { ProjectLifecyclePanel, type ProjectLifecycleStatus } from "../../../components/projects/project-lifecycle-panel";
import { ProjectSettingsPanel } from "../../../components/projects/project-settings-panel";
import { ProjectExecutionGateway } from "../../../components/projects/project-execution-gateway";
import { ProjectConfigProgress } from "./overview-panel";
import { ProjectSettingsTabs } from "../../../components/projects/project-settings-tabs";
import { WorkbenchShell } from "../../../components/workbench-shell";
import { Panel } from "../../../components/workbench-ui";
import { buildProjectLoopSettingsModel } from "../loops/page";
import { projectRepositoryConfigurationSchema } from "@humanthread/shared";
import { readGatewayProjectBinding } from "@humanthread/db";

export const dynamic = "force-dynamic";
export const PROJECT_SETTINGS_PAGE_TITLE = "项目设置";
/** Short code moved into the overview; the Loop workflow and onboarding tabs
 *  were removed because the designer and project panel already cover them. */
export const PROJECT_SETTINGS_TABS = ["overview", "gateway", "environment"] as const;
export type ProjectSettingsTab = typeof PROJECT_SETTINGS_TABS[number];

export function resolveProjectSettingsTab(searchParams: Record<string, string | string[] | undefined>): ProjectSettingsTab {
  const tab = typeof searchParams.tab === "string" ? searchParams.tab : undefined;
  return PROJECT_SETTINGS_TABS.includes(tab as ProjectSettingsTab) ? tab as ProjectSettingsTab : "overview";
}

export function projectGatewayManageHref(input: {
  companyId: string | null | undefined;
  projectId: string;
  gatewayGroupId: string | null;
}): string | null {
  if (!input.companyId) return null;
  // 未绑定时去聚合页（只读、可带公司上下文）；已绑定时走 launch 深链。
  if (!input.gatewayGroupId) return `/gateways?company=${encodeURIComponent(input.companyId)}`;
  return `/api/companies/${encodeURIComponent(input.companyId)}/gateway-groups/launch?groupId=${encodeURIComponent(input.gatewayGroupId)}&projectId=${encodeURIComponent(input.projectId)}`;
}

export default async function ProjectSettingsPage({ params, searchParams }: { params: Promise<{ projectId: string }>; searchParams?: Promise<WorkbenchSearchParams> }) {
  const [{ projectId }, raw] = await Promise.all([params, searchParams ?? Promise.resolve({})]);
  const { session, cookieStore } = await requireWorkbenchSession(`/projects/${projectId}/settings`);
  const [view, filters, quickCreateProjects, loopSettings] = await Promise.all([
    getProjectHubView({ projectId, userId: session.context.userId }),
    getWorkbenchCompanyFilters({ userId: session.context.userId }),
    getWorkbenchProjects({ userId: session.context.userId }),
    readProjectLoopSettings({ userId: session.context.userId, projectId }),
  ]);
  if (!view) notFound();
  const selected = getWorkbenchSelectedSpaceFilter({ filters, searchParamValue: getSingleWorkbenchSearchParam(raw, PROJECT_SPACE_SEARCH_PARAM), cookieValue: cookieStore.get(WORKBENCH_SPACE_COOKIE)?.value });
  const activeTab = resolveProjectSettingsTab(raw);
  const loopModel = loopSettings ? buildProjectLoopSettingsModel(loopSettings) : null;
  const repositoryConfiguration = projectRepositoryConfigurationSchema.safeParse(view.project.repositoryConfiguration);
  // 平台可能部署在公网，用户的私仓在内网，平台的“出站校验”永远可能失败；因此
  // 这里的完成条件是「凭证已保存」，而不是「平台已校验」。
  const repositoryCredentialConfigured = repositoryConfiguration.success;
  const gatewayBinding = view.project.companyId
    ? await readGatewayProjectBinding({ companyId: view.project.companyId, projectId })
    : null;
  const openMilestoneCount = view.roadmap.reduce((count, stage) => count + stage.milestones.filter((milestone) => milestone.status !== "completed" && milestone.status !== "cancelled").length, 0);
  const environmentEntries = view.project.environmentConfiguration && typeof view.project.environmentConfiguration === "object" && Array.isArray(Reflect.get(view.project.environmentConfiguration, "entries"))
    ? Reflect.get(view.project.environmentConfiguration, "entries") as unknown[]
    : [];
  const environmentEntryCount = environmentEntries.length;
  const environmentConfigured = environmentEntries.some((entry) => entry && typeof entry === "object" && Reflect.get(entry, "status") === "configured");
  const panelProps = {
    projectId,
    spaceId: view.project.spaceId,
    shortCode: view.project.shortCode,
    version: view.project.version,
    canEdit: view.project.capabilities.edit,
    developmentTemplateKey: view.project.developmentTemplateKey,
    developmentTemplateVersion: view.project.developmentTemplateVersion,
    developmentTemplateConfig: view.project.developmentTemplateConfig,
    productionBranch: view.project.productionBranch,
    stagingBranch: view.project.stagingBranch,
    releaseAgentProfileId: view.project.releaseAgentProfileId,
    environmentConfiguration: view.project.environmentConfiguration,
    environmentConfigurationVersion: view.project.environmentConfigurationVersion,
    mcpConfiguration: view.project.mcpConfiguration,
    developmentLoopVersionId: view.project.developmentLoopVersionId,
    releaseLoopVersionId: view.project.releaseLoopVersionId,
  };
  const gatewayManageHref = projectGatewayManageHref({
    companyId: view.project.companyId,
    projectId,
    gatewayGroupId: gatewayBinding && !("code" in gatewayBinding) ? gatewayBinding.gatewayGroupId : null,
  });
  return <WorkbenchShell activeKey="projects" title={`${view.project.name} · ${PROJECT_SETTINGS_PAGE_TITLE}`} subtitle="项目配置、执行网关与开箱准备" contentMode="workspace" loginEmail={session.loginEmail} spaceLabel={selected.label} selectedSpaceKey={selected.key} spaceFilters={filters} quickCreateProjects={quickCreateProjects} {...getWorkbenchShellLoginProps(session)}>
    <ProjectSettingsTabs projectId={projectId} activeTab={activeTab} canEdit={view.project.capabilities.edit}>{activeTab === "overview" ? <>
      <ProjectConfigProgress steps={[
        { title: "项目简称", note: view.project.shortCode ?? "未设置", href: `#project-short-code`, done: Boolean(view.project.shortCode) },
        { title: "环境与凭证", note: `${environmentEntryCount} 个环境项 · 版本 ${view.project.environmentConfigurationVersion ?? 1}`, href: `/projects/${encodeURIComponent(projectId)}/settings?tab=environment`, done: environmentConfigured },
        { title: "执行网关", note: gatewayBinding && !("code" in gatewayBinding) ? "已绑定网关" : "未绑定网关", href: `/projects/${encodeURIComponent(projectId)}/settings?tab=gateway`, done: Boolean(gatewayBinding && !("code" in gatewayBinding)) },
      ]} />
      <ProjectSettingsPanel {...panelProps} projectName={view.project.name} objective={view.project.objectiveExcerpt} section="overview" />
      {/* Short code used to be its own tab; it is one field, so it belongs here. */}
      <ProjectSettingsPanel {...panelProps} section="short-code" />
      <section className="dashboard-detail-section"><header><strong>项目生命周期</strong><small>不会改变已创建运行</small></header><ProjectLifecyclePanel projectId={projectId} status={view.project.status as ProjectLifecycleStatus} version={view.project.version} canManage={view.project.capabilities.changeLifecycle} openMilestoneCount={openMilestoneCount} /></section>
    </> : null}{activeTab === "gateway" ? <ProjectExecutionGateway projectId={projectId} companyId={view.project.companyId} canEdit={view.project.capabilities.edit} /> : null}{activeTab === "environment" ? <ProjectSettingsPanel {...panelProps} gatewayManageHref={gatewayManageHref} {...(loopModel?.project.workerResource ? { workerResource: loopModel.project.workerResource, workerImageVersionId: loopModel.project.workerResource.imageVersionId } : {})} section="environment" /> : null}</ProjectSettingsTabs>
  </WorkbenchShell>;
}
