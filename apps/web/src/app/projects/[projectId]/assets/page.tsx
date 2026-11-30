import { Images } from "lucide-react";
import { notFound } from "next/navigation";

import { listProjectAssets, listProjectDemos } from "@humanthread/db";

import { describeAssetStorageAdapters } from "../../../../lib/assets/storage-adapters";
import { getStorageSettings } from "../../../../lib/storage/storage-settings";

import { getWorkbenchShellLoginProps } from "../../../../lib/workbench/workbench-avatar";
import { getWorkbenchCompanyFilters } from "../../../../lib/workbench/workbench-companies";
import { getProjectHubView } from "../../../../lib/workbench/workbench-projects";
import { requireWorkbenchSession } from "../../../../lib/workbench/workbench-route-auth";
import { getWorkbenchSelectedSpaceFilter } from "../../../../lib/workbench/workbench-space-filters";
import { ProjectAssetLibrary } from "../../../components/assets/project-asset-library";
import { WorkbenchButton } from "../../../components/workbench-ui";
import { WorkbenchShell } from "../../../components/workbench-shell";

export const dynamic = "force-dynamic";

export default async function ProjectAssetsPage({ params }: { params: Promise<{ projectId: string }> }) {
  const { projectId } = await params;
  const { session } = await requireWorkbenchSession(`/projects/${projectId}/assets`);
  const [view, filters] = await Promise.all([
    getProjectHubView({ projectId, userId: session.context.userId }),
    getWorkbenchCompanyFilters({ userId: session.context.userId }),
  ]);
  if (!view) notFound();
  const selected = getWorkbenchSelectedSpaceFilter({ filters, searchParamValue: view.project.spaceId ?? projectId, cookieValue: undefined });
  let storage: ReturnType<typeof describeAssetStorageAdapters> = [];
  try {
    storage = describeAssetStorageAdapters(await getStorageSettings());
  } catch {
    storage = describeAssetStorageAdapters(null);
  }
  let assets: Awaited<ReturnType<typeof listProjectAssets>> = [];
  let demos: Awaited<ReturnType<typeof listProjectDemos>> = [];
  let backend: "connected" | "pending" = "connected";
  try {
    [assets, demos] = await Promise.all([listProjectAssets({ projectId }), listProjectDemos({ projectId })]);
    demos = demos.map((demo) => ({
      ...demo,
      versions: demo.versions.map((version) => ({
        ...version,
        previewUrl: version.entryPath.toLowerCase().endsWith(".html")
          ? `/api/projects/${encodeURIComponent(projectId)}/demos/${encodeURIComponent(version.id)}/preview?assetId=${encodeURIComponent(demo.id)}`
          : null,
      })),
    }));
  } catch {
    backend = "pending";
  }

  return <WorkbenchShell
    activeKey="projects"
    title={`${view.project.name} · 资产库`}
    subtitle="固定版本、扫描状态、存储健康、Demo 预览与 Worker 核对。后端未接入前只展示契约空态。"
    loginEmail={session.account?.email ?? session.loginEmail}
    spaceLabel={selected.label}
    selectedSpaceKey={selected.key}
    spaceFilters={filters}
    actions={<WorkbenchButton href={`/projects/${encodeURIComponent(projectId)}`} size="small"><Images size={14} aria-hidden="true" />返回项目</WorkbenchButton>}
    {...getWorkbenchShellLoginProps(session)}
  >
    <section className="dashboard-project-detail-page h-full min-h-0 overflow-y-auto">
      <ProjectAssetLibrary view={{ backend, assets, demos, storage }} projectId={projectId} />
    </section>
  </WorkbenchShell>;
}
