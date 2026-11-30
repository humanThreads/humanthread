import { assertCanWriteProject, prisma, smartTeamIdentityDigest } from "@humanthread/db";
import { createSmartTeamTemplateDraft, inspectSmartTeamRun, listSmartTeamTemplates, SmartTeamManagementError } from "@humanthread/orchestration-core";
import { notFound } from "next/navigation";
import { SmartTeamDesigner } from "@/app/components/smart-teams/smart-team-designer";
import { SmartTeamDispatch } from "@/app/components/smart-teams/smart-team-dispatch";
import { SmartTeamFlow } from "@/app/components/smart-teams/smart-team-flow";
import { SmartTeamRunDetail } from "@/app/components/smart-teams/smart-team-run-detail";
import { SmartTeamManualStep, type SmartTeamManualStepProps } from "@/app/components/smart-teams/smart-team-manual-step";
import { resolveSmartTeamRunPolicy } from "@/lib/orchestration/smart-team-runtime-commands";
import { listSmartTeamProjectMembers } from "@/lib/orchestration/smart-team-project";
import { listSmartTeamDispatchForm } from "@/lib/orchestration/smart-team-dispatch";
import { manualSmartTeamTrialId, smartTeamManualTrialEnabled } from "@/lib/orchestration/smart-team-manual-template";
import { readSmartTeamRun, smartTeamActorGateKeys } from "@/lib/orchestration/smart-team-run-read";
import { readSmartTeamWorkbench } from "@/lib/orchestration/smart-team-workbench";
import { SmartTeamWorkbench } from "@/app/components/smart-teams/smart-team-workbench";
import { SmartTeamTemplates } from "@/app/components/smart-teams/smart-team-templates";
import { WorkbenchShell } from "@/app/components/workbench-shell";
import { TeamSmartTeamNavigation } from "@/app/components/team-smart-team-navigation";
import { resolveSmartTeamPermission, smartTeamProjectService } from "@/lib/orchestration/smart-team-project";
import { getWorkbenchShellLoginProps } from "@/lib/workbench/workbench-avatar";
import { getWorkbenchCompanyFilters } from "@/lib/workbench/workbench-companies";
import { getWorkbenchProjects } from "@/lib/workbench/workbench-projects";
import { requireWorkbenchSession } from "@/lib/workbench/workbench-route-auth";
import { getSingleWorkbenchSearchParam, getWorkbenchSelectedSpaceFilter, PROJECT_SPACE_SEARCH_PARAM, WORKBENCH_SPACE_COOKIE, type WorkbenchSearchParams } from "@/lib/workbench/workbench-space-filters";

export const dynamic = "force-dynamic";

export default async function SmartTeamPage({ params, searchParams }: {
  params: Promise<{ projectId: string }>; searchParams?: Promise<WorkbenchSearchParams>;
}) {
  const [{ projectId }, query] = await Promise.all([params, searchParams ?? Promise.resolve({})]);
  const projectHref = `/projects/${encodeURIComponent(projectId)}`;
  const hub = `${projectHref}/smart-teams`;
  const { session, cookieStore } = await requireWorkbenchSession(hub);
  const actor = { projectId, userId: session.context.userId };
  const permission = await resolveSmartTeamPermission(actor);
  if (!permission) notFound();
  const mayManage = permission === "manage";
  const view = getSingleWorkbenchSearchParam(query, "view") ?? "workbench";
  const teamId = getSingleWorkbenchSearchParam(query, "team");
  if (!["workbench", "templates", "designer", "members", "dispatch", "flow", "detail"].includes(view)) notFound();
  if ((view === "designer" || view === "members") && (!teamId || !/^[a-f0-9]{32}$/.test(teamId))) notFound();
  if (view === "members" && !mayManage) notFound();
  const [project, spaceFilters, quickCreateProjects] = await Promise.all([
    prisma.project.findUnique({ where: { id: projectId }, select: { name: true } }),
    getWorkbenchCompanyFilters({ userId: actor.userId }),
    getWorkbenchProjects({ userId: actor.userId }),
  ]);
  if (!project) notFound();
  const selected = getWorkbenchSelectedSpaceFilter({ filters: spaceFilters,
    searchParamValue: getSingleWorkbenchSearchParam(query, PROJECT_SPACE_SEARCH_PARAM), cookieValue: cookieStore.get(WORKBENCH_SPACE_COOKIE)?.value });
  const teams = await smartTeamProjectService.list(actor);
  const selectedTeamId = teamId && teams.some((team) => team.id === teamId) ? teamId : teams[0]?.id ?? null;

  const body = await (async () => {
    if (view === "flow" || view === "detail") {
      const runId = getSingleWorkbenchSearchParam(query, "run");
      if (!runId) notFound();
      const run = await readSmartTeamRun({ ...actor, runId, ...(view === "detail" && { includeAcceptanceCriteria: true }) });
      if (!run) notFound();
      const policy = await resolveSmartTeamRunPolicy({ ...actor, runId }, run.task);
      const inspection = inspectSmartTeamRun(run.state, policy);
      const task = { id: run.task.id, shortId: run.task.shortId, title: run.task.title, createdAt: run.task.createdAt.toISOString(), priority: run.task.priority,
        ...(run.task.dueAt && { dueAt: run.task.dueAt.toISOString() }) };
      const shared = { projectId, runId, task, state: run.state, inspection, ...(run.task.assignee?.name && { assigneeName: run.task.assignee.name }) };
      if (view === "flow") {
        const people = policy.canOperate ? (await listSmartTeamProjectMembers(projectId)).filter((member) => member.kind === "human" && member.ready) : [];
        return <SmartTeamFlow {...shared} mayOperate={policy.canOperate} people={people} />;
      }
      const eligibleGateKeys = smartTeamActorGateKeys(run.state, inspection, policy, policy.actor.id);
      const eligibleSteps = await Promise.all(run.state.steps.flatMap((step) => {
        if (step.status !== "queued" && step.status !== "running") return [];
        const graph = run.state.definition.steps.find(({ key }) => key === step.key);
        if (!graph || (!step.assigneeId && graph.kind !== "human") || !policy.eligibleHumanIds.has(policy.actor.id)) return [];
        const attempt = step.attempts.at(-1);
        const role = run.state.definition.roles.find(({ key }) => key === graph.roleKey);
        if (step.status === "running" ? attempt?.actorKind !== "human" || attempt.actorId !== policy.actor.id :
          run.state.phase !== "active" || !(step.assigneeId ? step.assigneeId === policy.actor.id : role?.memberIds.includes(policy.actor.id))) return [];
        const current: SmartTeamManualStepProps["step"] = { key: step.key, name: graph.name, status: step.status, round: step.round, attempt: step.attempt, outputKeys: graph.outputs };
        return [(async () => {
          const attachments = current.status === "running" && attempt ? await prisma.taskAttachment.findMany({ where: { taskId: task.id,
            uploadedById: actor.userId, deletedAt: null, createdAt: { gte: new Date(attempt.openedAt) }, byteSize: { gt: 0, lte: 131072 },
            mimeType: { in: ["text/plain", "text/csv", "text/markdown", "application/json"] } }, orderBy: { createdAt: "desc" }, take: 30,
            select: { id: true, originalName: true } }) : [];
          return <SmartTeamManualStep key={current.key} projectId={projectId} runId={runId} runRevision={run.state.revision} step={current}
            attachments={attachments.map(({ id, originalName }) => ({ id, name: originalName }))} taskHref={`/tasks/${encodeURIComponent(task.id)}`}
            pausing={run.state.phase === "pausing"} />;
        })()];
      }));
      return <SmartTeamRunDetail {...shared} eligibleGateKeys={eligibleGateKeys} manualSteps={eligibleSteps} acceptanceCriteria={run.acceptanceCriteria ?? []} />;
    }
    if ((view === "designer" || view === "members") && teamId) {
      try {
        const team = await smartTeamProjectService.get(actor, teamId);
        return <SmartTeamDesigner key={`${team.id}:${view}`} projectId={projectId} projectName={project.name} team={team} mayManage={mayManage}
          options={mayManage ? await smartTeamProjectService.memberOptions(actor) : []} initialView={view} />;
      } catch (error) {
        if (error instanceof SmartTeamManagementError && ["not_found", "forbidden"].includes(error.code)) notFound();
        throw error;
      }
    }
    if (view === "workbench") {
      const cursor = getSingleWorkbenchSearchParam(query, "cursor");
      const model = await readSmartTeamWorkbench({ ...actor, ...(teamId && { teamId }), ...(cursor && { cursor }) });
      if (!model) notFound();
      const pageQuery = model.nextCursor ? new URLSearchParams({ view: "workbench", ...(teamId && { team: teamId }), cursor: model.nextCursor }) : null;
      return <SmartTeamWorkbench projectId={projectId} mayManage={mayManage} teams={model.teams} runs={model.runs} {...(teamId && { teamId })}
        now={new Date().toISOString()} hasMore={Boolean(pageQuery)} {...(pageQuery && { nextHref: `${hub}?${pageQuery}` })} />;
    }
    if (view === "dispatch") {
      let mayDispatch = true;
      try { await assertCanWriteProject(actor); } catch (error) {
        if (!(error instanceof Error) || !["Project not found", "Project access denied", "Project write access denied", "Invalid project space", "Invalid space ownership"].includes(error.message)) throw error;
        mayDispatch = false;
      }
      const { teams: options, milestones } = await listSmartTeamDispatchForm(projectId, teams.map((team) => team.id));
      return <SmartTeamDispatch projectId={projectId} projectName={project.name} embedded teams={options} milestones={milestones} mayDispatch={mayDispatch}
        draftOwnerKey={smartTeamIdentityDigest("human", actor.userId)} {...(teamId && { initialTeamId: teamId })} />;
    }
    if (view === "templates") {
      const templates = listSmartTeamTemplates().flatMap((summary) => {
        const definition = createSmartTeamTemplateDraft(summary.id);
        return definition ? [{ summary, definition }] : [];
      });
      return <SmartTeamTemplates projectId={projectId} projectName={project.name} teamCount={teams.length} mayManage={mayManage} templates={templates}
        {...(smartTeamManualTrialEnabled(projectId) && { manualTrialId: manualSmartTeamTrialId })} />;
    }
    notFound();
  })();

  // The shell subtitle carries the project name, so the title states the current
  // view instead of repeating "智能团队" above a project label.
  const viewTitles: Record<string, string> = { dispatch: "派发任务", templates: "行业团队模板", designer: "团队设计", members: "成员与角色", flow: "任务流转", detail: "任务详情", workbench: "团队工作台" };
  return <WorkbenchShell activeKey="team" title={viewTitles[view] ?? "智能团队"} subtitle={project.name} compact contentMode="workspace"
    loginEmail={session.loginEmail} {...getWorkbenchShellLoginProps(session)} spaceLabel={selected.label} selectedSpaceKey={selected.key}
    spaceFilters={spaceFilters} quickCreateProjects={quickCreateProjects}>
    <div className="flex h-full min-h-0 w-full min-w-0 flex-col overflow-hidden" data-smart-team-workspace={view}>
      <TeamSmartTeamNavigation projects={[{ id: projectId, name: project.name, smartTeamCount: teams.length }]} selectedProjectId={projectId}
        currentView={view} teamId={selectedTeamId} mayManage={mayManage} />
      <div className="min-h-0 w-full min-w-0 flex-1 overflow-auto">{body}</div>
    </div>
  </WorkbenchShell>;
}
