import { notFound } from "next/navigation";
import { prisma, smartTeamIdentityDigest } from "@humanthread/db";
import { SmartTeamDesigner } from "@/app/components/smart-teams/smart-team-designer";
import { TeamProjectGrant } from "@/app/components/team-project-grant";
import { WorkbenchShell } from "@/app/components/workbench-shell";
import { getWorkbenchCompanyFilters } from "@/lib/workbench/workbench-companies";
import { getWorkbenchShellLoginProps } from "@/lib/workbench/workbench-avatar";
import { requireWorkbenchSession } from "@/lib/workbench/workbench-route-auth";
import { getSingleWorkbenchSearchParam, getWorkbenchSelectedSpaceFilter, type WorkbenchSearchParams } from "@/lib/workbench/workbench-space-filters";
import { resolveSpaceTeamPermission, smartTeamSpaceService } from "@/lib/orchestration/smart-team-space-project";

export const dynamic = "force-dynamic";

export default async function SpaceSmartTeamPage({ params, searchParams }: {
  params: Promise<{ teamId: string }>;
  searchParams?: Promise<WorkbenchSearchParams>;
}) {
  const [{ teamId }, query] = await Promise.all([params, searchParams ?? Promise.resolve({})]);
  if (!/^[a-f0-9]{32}$/u.test(teamId)) notFound();
  const { session } = await requireWorkbenchSession(`/teams/${teamId}`);
  const userId = session.context.userId;
  const teamRecord = await prisma.smartTeamDefinitionRecord.findUnique({ where: { id: teamId }, select: { spaceId: true } });
  const spaceId = getSingleWorkbenchSearchParam(query, "spaceId") ?? teamRecord?.spaceId;
  if (!spaceId) notFound();
  const permission = await resolveSpaceTeamPermission({ spaceId, userId });
  if (!permission) notFound();
  const team = await smartTeamSpaceService.get(spaceId, userId, teamId).catch(() => null);
  if (!team) notFound();
  const mayManage = permission === "manage";
  const view = getSingleWorkbenchSearchParam(query, "view") === "members" ? "members" : "designer";
  if (view === "members" && !mayManage) notFound();
  const [spaceFilters, space, grants] = await Promise.all([
    getWorkbenchCompanyFilters({ userId }),
    prisma.space.findUnique({ where: { id: spaceId }, select: { name: true, companyId: true } }),
    prisma.smartTeamProjectGrant.findMany({ where: { spaceId, teamId, status: "active" }, select: { projectDigest: true } }),
  ]);
  const companyProjects = space?.companyId
    ? await prisma.project.findMany({ where: { companyId: space.companyId }, select: { id: true, name: true }, orderBy: { name: "asc" } })
    : [];
  const grantedProjects = companyProjects.filter((project) => grants.some((grant) => grant.projectDigest === smartTeamIdentityDigest("project", project.id)));
  const selected = getWorkbenchSelectedSpaceFilter({ filters: spaceFilters, searchParamValue: undefined, cookieValue: undefined });
  const options = mayManage ? await smartTeamSpaceService.memberOptions(spaceId, userId) : [];
  const apiBase = `/api/spaces/${encodeURIComponent(spaceId)}/smart-teams`;
  const contextHref = `/teams/${teamId}?spaceId=${encodeURIComponent(spaceId)}`;
  return <WorkbenchShell activeKey="team" title="团队" hidePageHeader contentMode="workspace"
    loginEmail={session.loginEmail} {...getWorkbenchShellLoginProps(session)} spaceLabel={selected.label} selectedSpaceKey={selected.key} spaceFilters={spaceFilters}>
    <SmartTeamDesigner projectId={teamId} projectName={space?.name ?? "公司空间"} team={team} options={options} mayManage={mayManage}
      initialView={view} apiBase={apiBase} contextHref={contextHref} embedded backHref="/team"
      headerAccessory={<TeamProjectGrant spaceId={spaceId} teamId={teamId} projects={companyProjects.filter((project) => !grantedProjects.some((granted) => granted.id === project.id))} />} />
  </WorkbenchShell>;
}
