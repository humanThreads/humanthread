import { getRecoveryState } from "@humanthread/db";
import { HeartPulse } from "lucide-react";
import { notFound } from "next/navigation";

import { getWorkbenchShellLoginProps } from "../../../../lib/workbench/workbench-avatar";
import { getWorkbenchCompanyFilters } from "../../../../lib/workbench/workbench-companies";
import { getProjectHubView } from "../../../../lib/workbench/workbench-projects";
import { requireWorkbenchSession } from "../../../../lib/workbench/workbench-route-auth";
import { getWorkbenchSelectedSpaceFilter } from "../../../../lib/workbench/workbench-space-filters";
import { RecoveryPanel } from "../../../components/recovery/recovery-panel";
import { WorkbenchButton } from "../../../components/workbench-ui";
import { WorkbenchShell } from "../../../components/workbench-shell";

export const dynamic = "force-dynamic";

export default async function ProjectRecoveryPage({ params }: { params: Promise<{ projectId: string }> }) {
  const { projectId } = await params;
  const { session } = await requireWorkbenchSession(`/projects/${projectId}/recovery`);
  const [view, filters] = await Promise.all([
    getProjectHubView({ projectId, userId: session.context.userId }),
    getWorkbenchCompanyFilters({ userId: session.context.userId }),
  ]);
  if (!view) notFound();
  const selected = getWorkbenchSelectedSpaceFilter({ filters, searchParamValue: view.project.spaceId ?? projectId, cookieValue: undefined });
  let state: Awaited<ReturnType<typeof getRecoveryState>> = { policy: null, decisions: [], remaining: { attempts: 0, cost: "未接入", durationMinutes: 0 }, sideEffectBlocked: false };
  let backend: "connected" | "pending" = "connected";
  try {
    state = await getRecoveryState({ projectId });
  } catch {
    backend = "pending";
  }
  return <WorkbenchShell
    activeKey="projects"
    title={`${view.project.name} · Loop 恢复`}
    subtitle="恢复策略、决策证据、预算与人工边界；后端未接入前只展示契约空态。"
    loginEmail={session.account?.email ?? session.loginEmail}
    spaceLabel={selected.label}
    selectedSpaceKey={selected.key}
    spaceFilters={filters}
    actions={<WorkbenchButton href={`/projects/${encodeURIComponent(projectId)}`} size="small"><HeartPulse size={14} aria-hidden="true" />返回项目</WorkbenchButton>}
    {...getWorkbenchShellLoginProps(session)}
  >
    <section className="dashboard-project-detail-page h-full min-h-0 overflow-y-auto">
      <RecoveryPanel state={{ backend, ...state }} projectId={projectId} canManage={view.project.capabilities.manageRoadmap} />
    </section>
  </WorkbenchShell>;
}
