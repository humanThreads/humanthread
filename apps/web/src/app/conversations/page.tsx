import { withDatabaseRoute, chatDigest, prisma } from "@humanthread/db";
import { readSmartTeamDraftDefinition } from "@humanthread/orchestration-core";
import { getTaskCollection } from "../../lib/tasks/task-read-model";
import { parseTaskQuery } from "../../lib/tasks/task-query";
import { getWorkbenchCompanyMembers } from "../../lib/workbench/workbench-settings";
import { requireWorkbenchIdentity } from "../../lib/workbench/workbench-route-auth";
import { getWorkbenchCompanyFilters } from "../../lib/workbench/workbench-companies";
import { getWorkbenchShellLoginProps } from "../../lib/workbench/workbench-avatar";
import { WORKBENCH_SPACE_COOKIE, getWorkbenchSelectedSpaceFilter } from "../../lib/workbench/workbench-space-filters";
import { listVisibleGroupConversations } from "../../lib/orchestration/group-conversation-service";
import { WorkbenchShell } from "../components/workbench-shell";
import { ConversationWorkbench, type ConversationSummary } from "./conversation-workbench";

export const dynamic = "force-dynamic";

export default async function ConversationsPage() {
  return withDatabaseRoute("page:/conversations", async () => {
    const { session, cookieStore } = await requireWorkbenchIdentity("/conversations");
    const filters = await getWorkbenchCompanyFilters({ userId: session.context.userId });
    const selected = getWorkbenchSelectedSpaceFilter({
      filters, searchParamValue: undefined,
      cookieValue: cookieStore.get(WORKBENCH_SPACE_COOKIE)?.value,
    });
    const collection = await getTaskCollection({
      userId: session.context.userId,
      ...(selected.spaceId ? { spaceId: selected.spaceId } : {}),
      query: parseTaskQuery({}), timeZone: "Asia/Shanghai", pageSize: 100,
    });
    const tasks = collection.listRows.filter((task) => task.project?.id);
    const taskByDigest = new Map(tasks.map((task) => [chatDigest("task", task.id), task]));
    const projects = [...new Map(tasks.map((task) => [task.project!.id, { id: task.project!.id, name: task.project!.name }])).values()];
    const projectByDigest = new Map(projects.map((project) => [chatDigest("project", project.id), project]));
    const groups = await listVisibleGroupConversations({ actorUserId: session.context.userId, projectIds: projects.map((project) => project.id) });
    const conversations: ConversationSummary[] = groups.map((group) => ({
      id: group.id,
      title: group.title,
      projectId: projectByDigest.get(group.projectId)?.id ?? "",
      projectName: projectByDigest.get(group.projectId)?.name ?? "项目会话",
      participantCount: group.participantDigests.length,
      taskTitles: group.taskDigests.map((digest) => taskByDigest.get(digest)?.title).filter((title): title is string => Boolean(title)),
      messageCount: group.messageCount,
      lastMessage: group.lastMessage ?? null,
    }));
    const members = selected.companyId
      ? (await getWorkbenchCompanyMembers({ userId: session.context.userId, companyId: selected.companyId })).members
          .map((member) => ({ id: member.user.id, name: member.user.name }))
      : [];
    const taskOptions = tasks.map((task) => ({ id: task.id, title: task.title, projectId: task.project!.id, projectName: task.project!.name }));
    // @ 可提及对象：任务（shortId 可快速搜索）、知识库、智能员工。
    // 只把有 shortId 的任务作为候选（没有短号无法快速搜索）。
    const mentionTasks = tasks.flatMap((task) => task.shortId
      ? [{ id: task.id, shortId: task.shortId, name: task.title }] : []);
    const mentionAgents = selected.companyId
      ? (await prisma.agentProfile.findMany({
          where: { spaceId: `space:company:${selected.companyId}`, status: "active" },
          select: { id: true, name: true },
          orderBy: [{ name: "asc" }, { id: "asc" }],
          take: 50,
        })).map((agent) => ({ id: agent.id, name: agent.name }))
      : [];
    // 团队候选：@ 后该团队全部智能成员加入会话。
    const mentionTeams = selected.companyId
      ? (await prisma.smartTeamDefinitionRecord.findMany({
          where: { spaceId: `space:company:${selected.companyId}` },
          select: { id: true, draft: true },
          take: 50,
        })).flatMap((team) => {
          try {
            const parsed = readSmartTeamDraftDefinition(team.draft);
            return [{ id: team.id, name: parsed.name }];
          } catch { return []; }
        })
      : [];
    // 知识库候选取自项目文档：这是当前真实存在的知识资产。
    const mentionKnowledge = projects.length > 0
      ? (await prisma.document.findMany({
          where: { projectId: { in: projects.map((project) => project.id) }, deletedAt: null },
          select: { id: true, title: true },
          orderBy: [{ updatedAt: "desc" }, { id: "asc" }],
          take: 50,
        })).map((doc) => ({ id: doc.id, name: doc.title }))
      : [];
    const authorNames = Object.fromEntries([
      [chatDigest("actor", session.context.userId), session.account.name],
      ...(selected.companyId ? (await getWorkbenchCompanyMembers({ userId: session.context.userId, companyId: selected.companyId })).members.map((member) => [chatDigest("actor", member.user.id), member.user.name] as const) : []),
    ]);

    return <WorkbenchShell
      activeKey="conversations"
      title="会话工作台"
      hidePageHeader
      loginEmail={session.loginEmail}
      selectedSpaceKey={selected.key}
      spaceFilters={filters}
      {...getWorkbenchShellLoginProps(session)}
    >
      <ConversationWorkbench
        conversations={conversations}
        currentUserDigest={chatDigest("actor", session.context.userId)}
        authorNames={authorNames}
        members={members}
        projects={projects}
        taskOptions={taskOptions}
        mentions={{ tasks: mentionTasks, teams: mentionTeams, knowledge: mentionKnowledge, agents: mentionAgents }}
      />
    </WorkbenchShell>;
  });
}
