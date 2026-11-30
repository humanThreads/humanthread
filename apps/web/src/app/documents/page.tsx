import { withDatabaseRoute } from "@humanthread/db";
import { getWorkbenchShellLoginProps } from "../../lib/workbench/workbench-avatar";
import { buildWorkbenchCompanyFilters } from "../../lib/workbench/workbench-companies";
import { listAccessibleSpaces } from "../../../../../packages/db/src/index";
import {
  getWorkbenchDocument,
  listWorkbenchDocumentTree,
} from "../../lib/workbench/workbench-documents";
import { requireWorkbenchIdentity } from "../../lib/workbench/workbench-route-auth";
import {
  PROJECT_SPACE_SEARCH_PARAM,
  getPreferredWorkbenchSpaceKey,
  getSingleWorkbenchSearchParam,
  selectWorkbenchProjectSpaceFilter,
  WORKBENCH_SPACE_COOKIE,
  type WorkbenchSearchParams,
} from "../../lib/workbench/workbench-space-filters";
import {
  sortWorkbenchSpaces,
  selectWorkbenchRootDocumentSpaceId,
} from "../../lib/workbench/workbench-spaces";
import { DocumentWorkspace } from "../components/document-workspace";
import { WorkbenchShell } from "../components/workbench-shell";
import { getProjectListItems } from "../../lib/workbench/workbench-projects";

export const dynamic = "force-dynamic";

export const DOCUMENTS_PAGE_SECTION_TITLES = [
  "文档目录",
  "空间文档",
  "项目文档",
  "回收站",
] as const;

export function selectInitialDocumentId(tree: { groups: Array<{ documents: Array<{ id: string }> }> }) {
  return tree.groups.flatMap((group) => group.documents)[0]?.id;
}

interface DocumentsPageProps {
  searchParams?: Promise<WorkbenchSearchParams>;
}

export default async function DocumentsPage({ searchParams }: DocumentsPageProps) {
  return withDatabaseRoute("page:/documents", async () => {
    const resolvedSearchParams = await searchParams;
    const { session, cookieStore } = await requireWorkbenchIdentity("/documents");
    const { context, loginEmail } = session;
    const accessibleSpaces = await listAccessibleSpaces({ userId: context.userId });
    const companyFilters = buildWorkbenchCompanyFilters(accessibleSpaces);
    const spaces = sortWorkbenchSpaces(accessibleSpaces);
    const requestedFilter = selectWorkbenchProjectSpaceFilter(
      companyFilters,
      getPreferredWorkbenchSpaceKey({
        searchParamValue: getSingleWorkbenchSearchParam(
          resolvedSearchParams,
          PROJECT_SPACE_SEARCH_PARAM,
        ),
        cookieValue: cookieStore.get(WORKBENCH_SPACE_COOKIE)?.value,
      }),
    );
    const requestedSpaceId = selectWorkbenchRootDocumentSpaceId(spaces, requestedFilter);
    const selectedSpace = spaces.find((space) => space.id === requestedSpaceId) ?? spaces[0];
    const selectedFilter = selectedSpace?.type === "personal"
      ? companyFilters.find((filter) => filter.key === "personal")
      : companyFilters.find((filter) => filter.companyId === selectedSpace?.companyId);
    const selectedProjectId = getSingleWorkbenchSearchParam(resolvedSearchParams, "project");
    const projects = selectedSpace?.companyId
      ? (await getProjectListItems({ userId: context.userId, companyId: selectedSpace.companyId })).filter((project) => project.spaceId === selectedSpace.id)
      : [];
    const validProjectId = projects.some((project) => project.id === selectedProjectId) ? selectedProjectId : undefined;
    const tree = selectedSpace
      ? await listWorkbenchDocumentTree({ userId: context.userId, spaceId: selectedSpace.id, ...(validProjectId ? { projectId: validProjectId } : {}) })
      : { spaceId: "", groups: [], trash: [] };
    const initialDocumentId = selectInitialDocumentId(tree);
    const initialDocument = initialDocumentId
      ? await getWorkbenchDocument({ userId: context.userId, documentId: initialDocumentId })
      : undefined;
    const initialGroupKey = initialDocument
      ? initialDocument.projectId ? `project:${initialDocument.projectId}` : `space:${initialDocument.spaceId}`
      : null;
    const initialCanWrite = initialGroupKey
      ? tree.groups.find((group) => group.key === initialGroupKey)?.canWrite ?? false
      : undefined;

    return (
      <WorkbenchShell
hidePageHeader
              activeKey="documents"
        title="文档中心"
        contentMode="workspace"
        compact
        loginEmail={loginEmail}
        spaceLabel={selectedSpace?.name ?? "暂无空间"}
        selectedSpaceKey={selectedFilter?.key ?? "personal"}
        spaceFilters={companyFilters}
        {...getWorkbenchShellLoginProps(session)}
      >
        <DocumentWorkspace
          tree={tree}
          projects={projects.map((project) => ({ id: project.id, name: project.name }))}
          {...(initialDocument ? { document: initialDocument } : {})}
          {...(initialCanWrite !== undefined ? { canWrite: initialCanWrite } : {})}
          {...(validProjectId ? { selectedProjectId: validProjectId } : {})}
        />
      </WorkbenchShell>
    );
  });
}
