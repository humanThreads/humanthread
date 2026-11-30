import { collaborationDigest, prisma, withDatabaseRoute } from "@humanthread/db";
import { notFound } from "next/navigation";
import { listTaskAgentProfiles } from "../../../lib/orchestration/agent-read-model";
import { getTaskDetailView } from "../../../lib/tasks/task-read-model";
import { listTaskLabelDefinitions } from "../../../lib/tasks/task-settings";
import { getWorkbenchShellLoginProps } from "../../../lib/workbench/workbench-avatar";
import { getWorkbenchCompanyFilters } from "../../../lib/workbench/workbench-companies";
import { getWorkbenchProjects } from "../../../lib/workbench/workbench-projects";
import { requireWorkbenchSession } from "../../../lib/workbench/workbench-route-auth";
import { getWorkbenchCompanyMembers } from "../../../lib/workbench/workbench-settings";
import { TaskDetail } from "../../components/tasks/task-detail";
import { buildChatRoomIdentity } from "@humanthread/orchestration-core";
import { loadExpertCollaborationView } from "../../../lib/orchestration/expert-collaboration-view";
import { listVisibleGroupConversations } from "../../../lib/orchestration/group-conversation-service";
import { WorkbenchShell } from "../../components/workbench-shell";

export const dynamic = "force-dynamic";
export const TASK_DETAIL_SECTION_TITLES = ["任务字段", "正文", "协作", "关联", "Loop"] as const;

export default async function TaskDetailPage({ params }: { params: Promise<{ taskId: string }> }) {
  return withDatabaseRoute("page:/tasks/[taskId]", async () => {
    const taskId = decodeURIComponent((await params).taskId);
    const { session } = await requireWorkbenchSession(`/tasks/${taskId}`);
    const [filters, detail] = await Promise.all([
      getWorkbenchCompanyFilters({ userId: session.context.userId }),
      getTaskDetailView({ userId: session.context.userId, taskId, includeArchived: true, detailMode: "paged-v1" }),
    ]);
    if (!detail?.task.space?.id) notFound();
    const spaceId = detail.task.space.id;
    const selected = filters.find((filter) => filter.spaceId === spaceId);
    const [companyMembers, projects, labels, agentProfiles] = await Promise.all([
      selected?.companyId ? getWorkbenchCompanyMembers({ userId: session.context.userId, companyId: selected.companyId }) : Promise.resolve({ company: null, members: [] }),
      getWorkbenchProjects({ userId: session.context.userId, ...(selected?.companyId ? { companyId: selected.companyId } : {}), ...(selected?.ownerType ? { ownerType: selected.ownerType } : {}) }),
      listTaskLabelDefinitions({ userId: session.context.userId, spaceId }),
      listTaskAgentProfiles({ userId: session.context.userId, taskId }),
    ]);
    const projectId = detail.task.project?.id;
    const visibleRoomIds = new Set<string>();
    if (projectId) {
      visibleRoomIds.add(buildChatRoomIdentity({ kind: "task", projectId, targetId: taskId }).roomId);
      const groups = await listVisibleGroupConversations({
        actorUserId: session.context.userId,
        projectIds: projects.map((project) => project.id),
      }).catch(() => []);
      for (const group of groups) visibleRoomIds.add(group.id);
    }
    const smartTeamRequest = projectId
      ? await prisma.collaborationRequestRecord.findFirst({
          where: { taskDigest: collaborationDigest("task", taskId) },
          orderBy: { createdAt: "desc" },
          select: { questionSnapshot: true },
        })
      : null;
    const smartTeamTask = Boolean(
      smartTeamRequest?.questionSnapshot
      && typeof smartTeamRequest.questionSnapshot === "object"
      && !Array.isArray(smartTeamRequest.questionSnapshot)
      && ("teamId" in smartTeamRequest.questionSnapshot || "source" in smartTeamRequest.questionSnapshot),
    );
    const expertCollaboration = projectId && !smartTeamTask
      ? await loadExpertCollaborationView({
          actorUserId: session.context.userId,
          projectId,
          taskId,
          visibleRoomIds,
        }).catch(() => null)
      : null;
    const members = selected?.ownerType === "company"
      ? companyMembers.members.map((member) => ({ id: member.user.id, name: member.user.name }))
      : [{ id: session.context.userId, name: session.account.name }];
    return <WorkbenchShell activeKey="tasks" title={detail.task.title} subtitle="任务详情" contentMode="workspace" loginEmail={session.loginEmail} spaceLabel={selected?.label ?? "任务空间"} selectedSpaceKey={selected?.key ?? "all"} spaceFilters={filters} {...getWorkbenchShellLoginProps(session)}>
      <TaskDetail detail={detail as never} layout="page" queryString="" showTeamConversation members={members} projects={projects.map((project) => ({ id: project.id, name: project.name }))} labels={labels as never[]} agentProfiles={agentProfiles} {...(expertCollaboration ? { expertCollaboration } : {})} />
    </WorkbenchShell>;
  });
}
