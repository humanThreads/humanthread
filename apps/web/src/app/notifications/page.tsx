import Link from "next/link";
import { getWorkbenchCompanyFilters } from "../../lib/workbench/workbench-companies";
import { listAccessibleProjectDocuments } from "../../lib/workbench/workbench-documents";
import { getWorkbenchOverview } from "../../lib/workbench/workbench-overview";
import { getWorkbenchDashboardData } from "../../lib/workbench/workbench-dashboard";
import { getWorkbenchShellLoginProps } from "../../lib/workbench/workbench-avatar";
import { requireWorkbenchIdentity } from "../../lib/workbench/workbench-route-auth";
import {
  WORKBENCH_SPACE_COOKIE,
  getSingleWorkbenchSearchParam,
  getWorkbenchSelectedSpaceFilter,
  type WorkbenchSearchParams,
} from "../../lib/workbench/workbench-space-filters";
import {
  buildWorkbenchNotificationFeed,
  listAccessibleLoopNotificationIntents,
} from "../../lib/workbench/workbench-notifications";
import { getReadWorkbenchNotificationIds } from "../../lib/workbench/workbench-notification-state";
import { collectWorkbenchNotificationIds } from "../../lib/workbench/workbench-notifications";
import { ArrowRight, ArrowUpRight, Bell, ChevronLeft, ChevronRight, Search } from "lucide-react";
import { WorkbenchShell } from "../components/workbench-shell";
import { MarkAllNotificationsReadButton } from "../components/mark-all-notifications-read-button";
import {
  SelectedTaskContextPanel,
  formatWorkbenchDateTime,
} from "../components/workbench-sections";
import { EmptyState, KpiCard, Panel, StatusPill, WorkbenchButton } from "../components/workbench-ui";

export const dynamic = "force-dynamic";

export const NOTIFICATIONS_PAGE_SECTION_TITLES = [
  "当前关注任务",
  "站内信概览",
  "最近动态",
  "项目入口",
] as const;

export const NOTIFICATION_PAGE_SIZE = 10;

interface NotificationsPageProps {
  searchParams?: Promise<WorkbenchSearchParams>;
}

export default async function NotificationsPage({
  searchParams,
}: NotificationsPageProps = {}) {
  const resolvedSearchParams = await searchParams;
  const { session, cookieStore } = await requireWorkbenchIdentity("/notifications");
  const { context, loginEmail } = session;
  const companyFilters = await getWorkbenchCompanyFilters({
    userId: context.userId,
  });
  const selectedSpaceKey = cookieStore.get(WORKBENCH_SPACE_COOKIE)?.value ?? "all";
  const selectedFilter = getWorkbenchSelectedSpaceFilter({
    filters: companyFilters,
    searchParamValue: selectedSpaceKey,
    cookieValue: undefined,
  });
  const selectedTaskId =
    getSingleWorkbenchSearchParam(resolvedSearchParams, "taskId") ?? null;
  const [overview, documents, dashboardData, loopNotifications] = await Promise.all([
    getWorkbenchOverview({
      teamId: context.teamId,
      userId: context.userId,
      ...(selectedFilter.companyId ? { companyId: selectedFilter.companyId } : {}),
      ...(selectedFilter.ownerType ? { ownerType: selectedFilter.ownerType } : {}),
    }),
    listAccessibleProjectDocuments({
      userId: context.userId,
      ...(selectedFilter.companyId ? { companyId: selectedFilter.companyId } : {}),
      ...(selectedFilter.ownerType ? { ownerType: selectedFilter.ownerType } : {}),
    }),
    selectedTaskId
      ? getWorkbenchDashboardData({
          teamId: context.teamId,
          userId: context.userId,
          selectedTaskId,
          ...(selectedFilter.companyId ? { companyId: selectedFilter.companyId } : {}),
          ...(selectedFilter.ownerType ? { ownerType: selectedFilter.ownerType } : {}),
        })
      : Promise.resolve(null),
    listAccessibleLoopNotificationIntents({
      userId: context.userId,
      ...(selectedFilter.companyId ? { companyId: selectedFilter.companyId } : {}),
      ...(selectedFilter.ownerType ? { ownerType: selectedFilter.ownerType } : {}),
    }),
  ]);
  const readNotificationIds = await getReadWorkbenchNotificationIds({
    userId: context.userId,
    notificationIds: collectWorkbenchNotificationIds({
      currentTask: overview.currentTask,
      timelineEvents: overview.timeline.events,
      documents,
    }),
  });
  const feed = buildWorkbenchNotificationFeed({
    currentTask: overview.currentTask,
    timelineEvents: overview.timeline.events,
    documents,
    loopNotifications,
    readNotificationIds,
  });

  const queryValue = getSingleWorkbenchSearchParam(resolvedSearchParams, "q") ?? "";
  const scopeParam = getSingleWorkbenchSearchParam(resolvedSearchParams, "scope");
  const kindParam = getSingleWorkbenchSearchParam(resolvedSearchParams, "type") ?? "all";
  const requestedPage = Number.parseInt(getSingleWorkbenchSearchParam(resolvedSearchParams, "page") ?? "1", 10);
  const scope = scopeParam === "unread" || scopeParam === "mention" || scopeParam === "system" ? scopeParam : "all";
  const notifications = feed.items;
  const unreadNotifications = notifications.filter((notification) => notification.isUnread);
  const mentionNotifications = notifications.filter((notification) => /@|评论|提到/u.test(`${notification.title}${notification.description}`));
  const systemNotifications = notifications.filter((notification) => /系统|Worker|容量|平台/u.test(`${notification.title}${notification.description}`));
  const scopedNotifications = scope === "unread" ? unreadNotifications
    : scope === "mention" ? mentionNotifications
      : scope === "system" ? systemNotifications
        : notifications;
  const visibleNotifications = queryValue
    ? scopedNotifications.filter((notification) => `${notification.title}${notification.description}`.toLowerCase().includes(queryValue.trim().toLowerCase()))
    : scopedNotifications;
  const kindOptions = [...new Set(notifications.map((notification) => notification.kind))].sort((left, right) => left.localeCompare(right, "zh-CN"));
  const typedNotifications = kindParam !== "all" && kindOptions.includes(kindParam)
    ? visibleNotifications.filter((notification) => notification.kind === kindParam)
    : visibleNotifications;
  const pageCount = Math.max(1, Math.ceil(typedNotifications.length / NOTIFICATION_PAGE_SIZE));
  const page = Math.min(Math.max(Number.isFinite(requestedPage) ? requestedPage : 1, 1), pageCount);
  const pageNotifications = typedNotifications.slice((page - 1) * NOTIFICATION_PAGE_SIZE, page * NOTIFICATION_PAGE_SIZE);
  const notificationHref = (changes: { scope?: string; type?: string; page?: number }) => {
    const params = new URLSearchParams();
    const nextScope = changes.scope ?? scope;
    const nextKind = changes.type ?? kindParam;
    const nextPage = changes.page ?? 1;
    if (queryValue) params.set("q", queryValue);
    if (nextScope !== "all") params.set("scope", nextScope);
    if (nextKind !== "all") params.set("type", nextKind);
    if (nextPage > 1) params.set("page", String(nextPage));
    const query = params.toString();
    return query ? `/notifications?${query}` : "/notifications";
  };

  return (
    <WorkbenchShell
      activeKey="notifications"
      title="通知中心"
      loginEmail={loginEmail}
      spaceLabel={selectedFilter.label}
      selectedSpaceKey={selectedFilter.key}
      spaceFilters={companyFilters}
      notificationUnreadCount={feed.summary.unreadCount}
      {...getWorkbenchShellLoginProps(session)}
    >
      <SelectedTaskContextPanel detail={dashboardData?.detail ?? null} />
      <section className="dashboard-view-panel dashboard-notice-workspace" data-notice-workspace="" aria-label="提醒工作区">
        <header className="dashboard-task-toolbar">
          <label className="dashboard-field dashboard-field--search">
            <Search aria-hidden="true" />
            <input type="search" defaultValue={queryValue} placeholder="搜索提醒、项目、任务" aria-label="搜索提醒" />
          </label>
          <div className="dashboard-task-toolbar__actions">
            <span className="dashboard-task-toolbar__count">{feed.summary.unreadCount} 条未读 · 今日 {feed.summary.todayCount} 条</span>
            <details className="dashboard-task-toolbar__menu">
              <summary className="dashboard-filter-button" title="提醒类型">
                <span>提醒类型{kindParam !== "all" ? ` · ${kindParam}` : ""}</span>
              </summary>
              <div className="dashboard-task-filter-cascade dashboard-task-filter-cascade--simple">
                <div className="dashboard-task-filter-cascade__groups" role="listbox" aria-label="提醒类型">
                  <Link role="option" aria-selected={kindParam === "all"} className={kindParam === "all" ? "is-active" : undefined} href={notificationHref({ type: "all" })}>全部类型</Link>
                  {kindOptions.map((kind) => <Link key={kind} role="option" aria-selected={kindParam === kind} className={kindParam === kind ? "is-active" : undefined} href={notificationHref({ type: kind })}>{kind}</Link>)}
                </div>
              </div>
            </details>
            <MarkAllNotificationsReadButton unreadCount={unreadNotifications.length} />
            <Link className="dashboard-filter-button" href="/tasks">处理任务</Link>
          </div>
        </header>
        <div className="dashboard-task-scopes">
          {([
            ["all", "全部", notifications.length],
            ["unread", "未读", unreadNotifications.length],
            ["mention", "@我", mentionNotifications.length],
            ["system", "系统", systemNotifications.length],
          ] as const).map(([key, label, count]) => (
            <Link key={key} href={notificationHref({ scope: key, type: "all" })} className={scope === key ? "dashboard-task-scope is-active" : "dashboard-task-scope"} aria-current={scope === key ? "true" : undefined}>
              {label}<em>{count}</em>
            </Link>
          ))}
        </div>
        <div className="dashboard-notice-table" data-notice-table="">
          <div className="dashboard-notice-head">
            <span>提醒</span>
            <span>时间</span>
            <span>操作</span>
          </div>
          <div className="dashboard-notice-rows" data-notice-rows="">
            {pageNotifications.map((notification) => (
              <Link
                key={notification.id}
                className={notification.isUnread ? "dashboard-notice-row is-unread" : "dashboard-notice-row is-read"}
                data-notice-id={notification.id}
                href={notification.openHref}
                aria-label={`打开提醒 ${notification.title}`}
              >
                <span className="dashboard-notice-row__main">
                  <span className="dashboard-notice-row__icon"><Bell aria-hidden="true" /></span>
                  <span className="dashboard-notice-row__body">
                    <span className="dashboard-notice-row__head">
                      <strong>{notification.title}</strong>
                      {notification.isUnread ? <em className="dashboard-notice-row__unread">未读</em> : null}
                    </span>
                    <small><span className="dashboard-notice-row__kind">{notification.kind}</span>{notification.description}</small>
                  </span>
                </span>
                <time>{notification.timeLabel}</time>
                <span className="dashboard-notice-row__action">查看<ArrowUpRight aria-hidden="true" /></span>
              </Link>
            ))}
          </div>
          {pageNotifications.length === 0 ? (
            <EmptyState
              title="通知中心暂时为空"
              description="当前空间还没有新的任务提醒、时间线更新或文档变更。可以先去任务中心查看待推进事项，或到文档中心补齐上下文。"
              action={<WorkbenchButton href="/tasks">打开任务中心</WorkbenchButton>}
            />
          ) : null}
        </div>
        <footer className="dashboard-notice-footer">
          <span>已显示 {pageNotifications.length} / {typedNotifications.length} 项 · 第 {page} / {pageCount} 页 · 当前空间 {selectedFilter.label} · 最近更新 {formatWorkbenchDateTime(overview.timeline.events.at(-1)?.createdAt)}</span>
          <div className="dashboard-notice-footer__actions">
            <Link className={page > 1 ? "dashboard-secondary-button" : "dashboard-secondary-button is-disabled"} aria-disabled={page <= 1} href={notificationHref({ page: Math.max(1, page - 1) })}><ChevronLeft aria-hidden="true" />上一页</Link>
            <Link className={page < pageCount ? "dashboard-secondary-button" : "dashboard-secondary-button is-disabled"} aria-disabled={page >= pageCount} href={notificationHref({ page: Math.min(pageCount, page + 1) })}>下一页<ChevronRight aria-hidden="true" /></Link>
            <Link href="/settings/account">通知设置<ArrowRight aria-hidden="true" /></Link>
          </div>
        </footer>
      </section>
    </WorkbenchShell>
  );
}
