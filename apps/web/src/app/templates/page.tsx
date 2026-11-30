import { getWorkbenchCompanyFilters } from "../../lib/workbench/workbench-companies";
import { getWorkbenchShellLoginProps } from "../../lib/workbench/workbench-avatar";
import { requireWorkbenchIdentity } from "../../lib/workbench/workbench-route-auth";
import {
  PROJECT_SPACE_SEARCH_PARAM,
  WORKBENCH_SPACE_COOKIE,
  getSingleWorkbenchSearchParam,
  getWorkbenchSelectedSpaceFilter,
  type WorkbenchSearchParams,
} from "../../lib/workbench/workbench-space-filters";
import { SmartTeamTemplates } from "../components/smart-teams/smart-team-templates";
import { createSmartTeamTemplateDraft, listSmartTeamTemplates } from "@humanthread/orchestration-core";
import { resolveSpaceTeamPermission } from "../../lib/orchestration/smart-team-space-project";
import { WorkbenchShell } from "../components/workbench-shell";

export const dynamic = "force-dynamic";
export const DEVELOPMENT_TEMPLATE_CATEGORY_SEARCH_PARAM = "category";
export const DEVELOPMENT_TEMPLATE_CATEGORY_TABS = [] as const;

export const TEMPLATES_PAGE_SECTION_TITLES = [] as const;

export default async function TemplatesPage({ searchParams }: { searchParams?: Promise<WorkbenchSearchParams> } = {}) {
  const raw = await searchParams;
  const { session, cookieStore } = await requireWorkbenchIdentity("/templates");
  const { context, loginEmail } = session;
  const companyFilters = await getWorkbenchCompanyFilters({ userId: context.userId });
  const selected = getWorkbenchSelectedSpaceFilter({
    filters: companyFilters,
    searchParamValue: getSingleWorkbenchSearchParam(raw, PROJECT_SPACE_SEARCH_PARAM),
    cookieValue: cookieStore.get(WORKBENCH_SPACE_COOKIE)?.value,
  });

  // 行业团队模板是模板库的唯一入口；旧 Loop 市场已退役。
  const industryTemplates = listSmartTeamTemplates().flatMap((summary) => {
    const definition = createSmartTeamTemplateDraft(summary.id);
    return definition ? [{ summary, definition }] : [];
  });
  const spaceId = selected.spaceId ?? (selected.companyId ? `space:company:${selected.companyId}` : null);
  const permission = spaceId ? await resolveSpaceTeamPermission({ spaceId, userId: context.userId }) : null;

  return (
    <WorkbenchShell
      activeKey="templates"
      title="模板库"
      compact
      loginEmail={loginEmail}
      selectedSpaceKey={selected.key}
      spaceFilters={companyFilters}
      {...getWorkbenchShellLoginProps(session)}
    >
      {industryTemplates.length && spaceId
        ? <SmartTeamTemplates flush spaceId={spaceId} spaceName={selected.label} teamCount={0}
            mayManage={permission === "manage"} templates={industryTemplates} />
        : <p>请先选择一个可管理的空间，再应用团队模板。</p>}
    </WorkbenchShell>
  );
}
