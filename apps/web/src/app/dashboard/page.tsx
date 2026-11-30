import { withDatabaseRoute } from "@humanthread/db";
import { DispatchDock } from "../components/dispatch-dock";
import { listAccessibleSmartTeams } from "../../lib/orchestration/smart-team-directory";
import { getWorkbenchCompanyFilters } from "../../lib/workbench/workbench-companies";
import { getWorkbenchShellLoginProps } from "../../lib/workbench/workbench-avatar";
import { createDashboardDocumentsLoader, getWorkbenchDashboardHomeData } from "../../lib/workbench/workbench-dashboard";
import { getProjectListItems } from "../../lib/workbench/workbench-projects";
import { getAgentControlPlane, listRecentFailedLoopRuns } from "../../lib/orchestration/agent-read-model";
import { countAccessibleTasksAwaitingAcceptance } from "../../lib/workbench/workbench-delivery-health-report";
import { getWorkbenchNotificationSummary } from "../../lib/workbench/workbench-notification-summary";
import { requireWorkbenchSession } from "../../lib/workbench/workbench-route-auth";
import { getLiveSessionControl } from "../../lib/live-session/live-session-store";
import {
  PROJECT_SPACE_SEARCH_PARAM,
  WORKBENCH_SPACE_COOKIE,
  getSingleWorkbenchSearchParam,
  getWorkbenchSelectedSpaceFilter,
  type WorkbenchSearchParams,
} from "../../lib/workbench/workbench-space-filters";
import { WorkbenchShell } from "../components/workbench-shell";
import {
  DashboardWorkbench,
  type DashboardWorkbenchFocus,
  type DashboardWorkbenchLoopItem,
  type DashboardWorkbenchProject,
  type DashboardWorkbenchQueueItem,
  type DashboardWorkbenchResource,
  type DashboardWorkbenchSession,
  type DashboardWorkbenchSignal,
} from "../components/dashboard-workbench";
import { DashboardActions } from "../components/dashboard-actions";
import { getTaskPrimaryAction } from "../../lib/workbench/workbench-task-analytics";

export const dynamic = "force-dynamic";

export const DASHBOARD_PRIMARY_SECTION_ORDER = ["queue", "running", "confirmation", "secondary"] as const;

interface DashboardPageProps {
  searchParams?: Promise<WorkbenchSearchParams>;
}

function formatRelativeTime(value: Date | string | null): string {
  if (!value) return "刚刚";
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return "刚刚";
  const minutes = Math.max(0, Math.round((Date.now() - date.getTime()) / 60_000));
  if (minutes < 1) return "刚刚";
  if (minutes < 60) return `${minutes} 分钟前`;
  const hours = Math.round(minutes / 60);
  return hours < 24 ? `${hours} 小时前` : `${Math.round(hours / 24)} 天前`;
}

function sessionTone(status: string): string {
  if (status === "active") return "success";
  if (status === "pending") return "warning";
  return "history";
}

function loopStatusGroup(status: string): DashboardWorkbenchLoopItem["status"] {
  if (status === "running") return "running";
  if (status === "waiting" || status === "waiting_approval") return "waiting";
  if (status === "failed" || status === "exhausted") return "failed";
  return "idle";
}

function loopStatusLabel(status: string): string {
  const labels: Record<string, string> = {
    created: "待启动",
    running: "运行中",
    waiting: "等待处理",
    waiting_approval: "等待审批",
    paused: "已暂停",
    failed: "失败",
    exhausted: "已耗尽",
  };
  return labels[status] ?? status;
}

/** Loop `statusReason` is a machine key such as `intervention:manual_request`;
    surface the ones a human can act on instead of printing the raw value. */
function humanInterventionDetail(reason: string | null): string {
  if (!reason) return "";
  if (reason.startsWith("intervention:")) return "等待人工介入";
  if (reason.startsWith("tui_page_interaction:")) return "等待页面交互";
  if (reason === "runtime_safety") return "运行安全暂停";
  return reason.length > 40 ? `${reason.slice(0, 40)}…` : reason;
}

export default async function DashboardPage({
  searchParams,
}: DashboardPageProps = {}) {
  return withDatabaseRoute("page:/dashboard", async () => {
    const resolvedSearchParams = await searchParams;
    const { session, cookieStore } = await requireWorkbenchSession("/dashboard");
    const { context, loginEmail } = session;
    const companyFilters = await getWorkbenchCompanyFilters({ userId: context.userId });
    const selectedFilter = getWorkbenchSelectedSpaceFilter({
      filters: companyFilters,
      searchParamValue: getSingleWorkbenchSearchParam(resolvedSearchParams, PROJECT_SPACE_SEARCH_PARAM),
      cookieValue: cookieStore.get(WORKBENCH_SPACE_COOKIE)?.value,
    });
    const filterKey = getSingleWorkbenchSearchParam(resolvedSearchParams, "filter");
    const viewKey = getSingleWorkbenchSearchParam(resolvedSearchParams, "view");
    const selectedTaskId = getSingleWorkbenchSearchParam(resolvedSearchParams, "taskId");
    // 共享范围仅限本次已鉴权页面调用；不使用模块缓存或跨请求缓存。
    const loadDocuments = createDashboardDocumentsLoader({
      userId: context.userId,
      ...(selectedFilter.companyId ? { companyId: selectedFilter.companyId } : {}),
      ...(selectedFilter.ownerType ? { ownerType: selectedFilter.ownerType } : {}),
    });
    const [data, projects, controlPlane, recentFailedLoops, awaitingAcceptance, liveSessions, notificationSummary] = await Promise.all([
      getWorkbenchDashboardHomeData({
        teamId: context.teamId,
        userId: context.userId,
        ...(filterKey ? { filterKey } : {}),
        ...(viewKey ? { viewKey } : {}),
        ...(selectedTaskId ? { selectedTaskId } : {}),
        ...(selectedFilter.companyId ? { companyId: selectedFilter.companyId } : {}),
        ...(selectedFilter.ownerType ? { ownerType: selectedFilter.ownerType } : {}),
      }, { listAccessibleProjectDocuments: loadDocuments }),
      getProjectListItems({
        userId: context.userId,
        ...(selectedFilter.companyId ? { companyId: selectedFilter.companyId } : {}),
        ...(selectedFilter.ownerType ? { ownerType: selectedFilter.ownerType } : {}),
      }),
      getAgentControlPlane({
        userId: context.userId,
        ownerType: selectedFilter.ownerType,
        companyId: selectedFilter.companyId,
      }),
      // The Agent page monitor stays on active runs; the home Loop tab also
      // surfaces failures from the last 72 hours that are worth a retry.
      listRecentFailedLoopRuns({
        userId: context.userId,
        ownerType: selectedFilter.ownerType,
        companyId: selectedFilter.companyId,
      }),
      countAccessibleTasksAwaitingAcceptance({
        userId: context.userId,
        ...(selectedFilter.spaceId ? { spaceId: selectedFilter.spaceId } : {}),
        assignedOnly: true,
      }),
      getLiveSessionControl().list({ userId: context.userId }),
      // The header badge must match the notifications page. Computing a partial
      // summary here (task timeline only) produced a different number than
      // /notifications, so both now read the same shared feed.
      getWorkbenchNotificationSummary({
        dependencies: { listAccessibleProjectDocuments: loadDocuments },
        teamId: context.teamId,
        userId: context.userId,
        ...(selectedFilter.companyId ? { companyId: selectedFilter.companyId } : {}),
        ...(selectedFilter.ownerType ? { ownerType: selectedFilter.ownerType } : {}),
      }),
    ]);
    const quickCreateInitialSpaceId = data.quickCreateProjects.find(
      (project) => project.id === context.projectId,
    )?.spaceId ?? selectedFilter.spaceId ?? undefined;
    // Each route reads its own space parameter: tasks uses `spaceKey`, agents and
    // the rest use `space`. Passing the wrong one silently drops the selection.
    const spaceQuery = `space=${encodeURIComponent(selectedFilter.key)}`;
    const taskSpaceQuery = `spaceKey=${encodeURIComponent(selectedFilter.key)}`;
    const detail = data.detail;
    const focusTask = detail?.task ?? null;
    const primaryAction = focusTask ? getTaskPrimaryAction(focusTask) : null;
    const focusProjectId = focusTask?.project.id;
    // Context-gap detectors (`missing_*`, `stale_activity`) describe project
    // hygiene, not the task's next step. Prefer a real state risk for the
    // decision slot and fall back to the computed next action.
    const focusDecision = detail
      ? detail.risks.find((risk) => !risk.id.startsWith("missing_") && risk.id !== "stale_activity")
        ?? { id: "next_action", title: detail.nextAction.label, description: detail.nextAction.description }
      : null;

    const focus: DashboardWorkbenchFocus | null = detail && focusTask ? {
      projectName: detail.task.project.name,
      projectHref: `${focusProjectId ? `/projects/${encodeURIComponent(focusProjectId)}` : "/projects"}?${spaceQuery}`,
      statusLabel: detail.risks.length > 0 ? "需关注" : "推进中",
      statusTone: detail.risks.length > 0 ? "amber" : "positive",
      title: focusTask.task.title,
      taskHref: `/tasks/${encodeURIComponent(focusTask.task.id)}`,
      meta: [
        { key: "owner", label: "负责人", value: detail.metadata.ownerLabel },
        { key: "priority", label: "优先级", value: detail.metadata.priorityLabel, ...(focusTask.priority === "high" ? { tone: "amber" as const } : {}) },
        { key: "due", label: "截止时间", value: detail.metadata.dueLabel },
        { key: "acceptance", label: "验收", value: `${detail.context.complete} / ${detail.context.total} 就绪` },
      ],
      decisionLabel: focusDecision?.title ?? "下一步",
      decisionCount: `${detail.risks.length} 项`,
      actions: [
        {
          key: "primary",
          label: primaryAction?.label ?? "打开任务",
          href: `/tasks/${encodeURIComponent(focusTask.task.id)}`,
          tone: "primary" as const,
        },
        { key: "approvals", label: "转交与阻塞", href: `/tasks/${encodeURIComponent(focusTask.task.id)}`, tone: "neutral" as const },
      ],
      footerKey: focusTask.task.id,
      footerProgress: (() => {
        if (focusTask.task.status === "blocked") return "已阻塞";
        if (focusTask.timeBucket === "overdue") return "已逾期";
        if (focusTask.task.status === "verifying") return "等待验收";
        if (focusTask.task.status === "active") return "执行中";
        return "待处理";
      })(),
      session: (() => {
        const match = liveSessions.find((item) => item.taskId === focusTask.task.id);
        return match
          ? { label: formatRelativeTime(match.updatedAt), href: `/agents?${spaceQuery}`, tone: sessionTone(match.status) }
          : null;
      })(),
    } : null;

    // "我的队列" only carries work assigned to me; tasks I merely created (or that
    // nobody owns yet) stay in the task center instead of padding the home queue.
    const taskQueue: DashboardWorkbenchQueueItem[] = data.queueTasks
      .map((task) => ({
      id: task.task.id,
      state: task.task.status === "active" ? "running" : "waiting",
      title: task.task.title,
      meta: `${task.project.name} · ${task.timeBucketLabel}`,
      owner: task.assignee?.name ?? "未指派",
      time: task.timeBucketLabel,
      href: `/tasks/${encodeURIComponent(task.task.id)}`,
      }));
    // Loop runs keep their own tab: a task queue filter ("待处理 / 运行") cannot
    // express "等待人工介入" or "失败待重试", and flattening them hid the two
    // waiting project Loops among eight tasks.
    const loopItems: DashboardWorkbenchLoopItem[] = [
      ...(controlPlane.loops ?? [])
        .filter((loop) => ["created", "running", "waiting", "waiting_approval", "paused"].includes(loop.status))
        .filter((loop) => loop.ownedByViewer)
        .map((loop) => ({ loop, failed: false })),
      ...recentFailedLoops.map((loop) => ({ loop, failed: true })),
    ].map(({ loop, failed }) => ({
      id: loop.id,
      title: loop.taskTitle,
      loopName: loop.loopName,
      scopeLabel: loop.scope === "project" ? "项目级 Loop" : "任务级 Loop",
      status: loopStatusGroup(loop.status),
      statusLabel: loopStatusLabel(loop.status),
      iteration: `迭代 ${loop.currentIteration}`,
      detail: failed ? "已失败，可重跑" : humanInterventionDetail(loop.waitingReason),
      href: `/loop-runs/${encodeURIComponent(loop.id)}`,
    }));

    const queue: DashboardWorkbenchQueueItem[] = taskQueue.slice(0, 10);

    const projectItems: DashboardWorkbenchProject[] = [...projects]
      .sort((left, right) => {
        const rank = { blocked: 0, at_risk: 1, healthy: 2, complete: 3, unknown: 4 };
        return rank[left.health] - rank[right.health];
      })
      .slice(0, 4)
      .map((project) => ({
        id: project.id,
        name: project.name,
        href: `/projects/${encodeURIComponent(project.id)}?${spaceQuery}`,
        progressLabel: `${project.stageProgress.completed} / ${project.stageProgress.total} 阶段`,
        progressWidth: project.stageProgress.percent,
        ...(project.health === "blocked" || project.health === "at_risk" ? { risk: project.health === "blocked" ? "已阻塞" : "需要关注" } : {}),
      }));

    const activeRuns = (controlPlane.runs?.filter((run) => run.ownedByViewer && ["queued", "running"].includes(run.status)).length ?? 0)
      + (controlPlane.loops?.filter((loop) => loop.ownedByViewer && ["created", "running", "waiting", "waiting_approval", "paused"].includes(loop.status)).length ?? 0);
    const onlineWorkers = controlPlane.workers?.filter((worker) => worker.status === "online").length ?? 0;
    const resources: DashboardWorkbenchResource[] = [
      {
        key: "team",
        label: "团队负载",
        meta: `${data.members.length} 位成员可协作`,
        value: `${data.members.length}`,
        load: Math.min(100, data.members.length * 8),
        href: `/team?${spaceQuery}`,
      },
      {
        key: "workers",
        label: "Worker 容量",
        meta: `在线实例 ${onlineWorkers}`,
        value: `${onlineWorkers}`,
        load: Math.min(100, onlineWorkers * 10),
        href: `/agents?${spaceQuery}`,
      },
      {
        key: "runs",
        label: "自动化运行",
        meta: activeRuns > 0 ? `${activeRuns} 项等待或运行中` : "当前没有运行中的 Loop",
        value: `${activeRuns}`,
        load: Math.min(100, activeRuns * 10),
        href: `/agents?${spaceQuery}`,
      },
    ];

    const signals: DashboardWorkbenchSignal[] = [
      ...data.actionSignals.map((signal) => ({
        key: signal.key,
        label: signal.label,
        count: signal.count,
        tone: signal.key === "blocked" ? "red" as const : "blue" as const,
        href: `/tasks?${taskSpaceQuery}&relation=${signal.key}`,
      })),
      {
        key: "acceptance",
        label: "待验收",
        count: awaitingAcceptance,
        tone: "positive",
        href: `/tasks?${taskSpaceQuery}&status=in_review`,
      },
      {
        key: "confirmation",
        label: "待确认",
        count: (controlPlane.approvals?.length ?? 0) + (controlPlane.loops?.filter((loop) => loop.status === "waiting_approval").length ?? 0),
        tone: "amber",
        href: `/agents?${spaceQuery}#approvals`,
      },
    ];

    const dashboardSessions: DashboardWorkbenchSession[] = liveSessions
      .filter((item) => !item.history)
      .slice(0, 3)
      .map((item) => ({
        id: item.id,
        title: item.targetDisplayName,
        meta: item.businessRun ? (item.businessRun.type === "agent_run" ? "Agent 运行" : "Loop 运行") : "执行会话",
        duration: formatRelativeTime(item.updatedAt),
        tone: sessionTone(item.status),
        href: `/agents?${spaceQuery}`,
      }));

    // Teams power the homepage workbench tab and the floating dispatch dock, so
    // they are not buried inside a project's nested tabs.
    const dashboardTeams = await listAccessibleSmartTeams({ projects: projects.map((project) => ({ id: project.id, name: project.name })) })
      .catch(() => []);

    return (
      <WorkbenchShell
        activeKey="workbench"
        title="我的工作台"
        subtitle=""
        loginEmail={loginEmail}
        spaceLabel={selectedFilter.label}
        selectedSpaceKey={selectedFilter.key}
        spaceFilters={companyFilters}
        notificationUnreadCount={notificationSummary.unreadCount}
        {...(quickCreateInitialSpaceId ? { quickCreateInitialSpaceId } : {})}
        quickCreateProjects={data.quickCreateProjects}
        quickCreateSelectedProjectId={context.projectId}
        {...getWorkbenchShellLoginProps(session)}
        actions={<DashboardActions spaceKey={selectedFilter.key} />}
      >
        <DashboardWorkbench
          focus={focus}
          queue={queue}
          loops={loopItems}
          projects={projectItems}
          teams={dashboardTeams}
          resources={resources}
          signals={signals}
          sessions={dashboardSessions}
        />
        <DispatchDock teams={dashboardTeams} />
      </WorkbenchShell>
    );
  });
}
