"use client";

import {
  Activity,
  ArrowRight,
  BadgeCheck,
  CalendarClock,
  ChartNoAxesCombined,
  ChevronRight,
  ClipboardCheck,
  CircleSlash,
  Flag,
  Inbox,
  MonitorPlay,
  ScanFace,
  Server,
  TriangleAlert,
  UserRound,
  Users,
} from "lucide-react";
import Link from "next/link";
import { useState } from "react";

export interface DashboardWorkbenchSignal {
  key: string;
  label: string;
  count: number;
  tone: "blue" | "positive" | "amber" | "red";
  href: string;
}

export interface DashboardWorkbenchFocus {
  projectName: string;
  projectHref: string;
  statusLabel: string;
  statusTone: "positive" | "amber" | "red" | "neutral";
  title: string;
  taskHref: string;
  meta: readonly { key: string; label: string; value: string; tone?: "amber" | "red" }[];
  decisionLabel: string;
  decisionCount: string;
  actions: readonly { key: string; label: string; href: string; tone: "primary" | "neutral" | "danger" }[];
  footerKey: string;
  footerProgress: string;
  session: { label: string; href: string; tone: string } | null;
}

export interface DashboardWorkbenchQueueItem {
  id: string;
  state: "waiting" | "running";
  title: string;
  meta: string;
  owner: string;
  time: string;
  href: string;
}

/** Loop runs live in their own tab: they carry lifecycle state (running /
    waiting on a human / failed) that a task-oriented queue filter cannot
    express. */
export interface DashboardWorkbenchLoopItem {
  id: string;
  title: string;
  loopName: string;
  scopeLabel: string;
  status: "running" | "waiting" | "idle" | "failed";
  statusLabel: string;
  iteration: string;
  detail: string;
  href: string;
}

export interface DashboardWorkbenchTeam {
  id: string;
  name: string;
  projectId: string;
  projectName: string;
  publishedVersion: number;
  roles?: readonly { key: string; name: string; kind: "human" | "agent"; duties: readonly string[] }[];
}

export interface DashboardWorkbenchProject {
  id: string;
  name: string;
  href: string;
  progressLabel: string;
  progressWidth: number;
  risk?: string;
}

export interface DashboardWorkbenchResource {
  key: string;
  label: string;
  meta: string;
  value: string;
  load: number;
  href: string;
}

export interface DashboardWorkbenchSession {
  id: string;
  title: string;
  meta: string;
  duration: string;
  tone: string;
  href: string;
}

function SignalIcon({ signalKey }: { signalKey: string }) {
  if (signalKey === "acceptance") return <BadgeCheck aria-hidden="true" />;
  if (signalKey === "confirmation") return <ScanFace aria-hidden="true" />;
  if (signalKey === "blocked") return <CircleSlash aria-hidden="true" />;
  return <Inbox aria-hidden="true" />;
}

function loopStatusTone(status: DashboardWorkbenchLoopItem["status"]) {
  if (status === "running") return "blue";
  if (status === "waiting") return "amber";
  if (status === "failed") return "red";
  return "neutral";
}

function ResourceIcon({ resourceKey }: { resourceKey: string }) {
  if (resourceKey === "workers") return <Server aria-hidden="true" />;
  if (resourceKey === "runs") return <ChartNoAxesCombined aria-hidden="true" />;
  return <Users aria-hidden="true" />;
}

export function DashboardWorkbench({
  focus,
  queue,
  loops,
  projects,
  teams = [],
  resources,
  signals,
  sessions,
}: {
  focus: DashboardWorkbenchFocus | null;
  queue: readonly DashboardWorkbenchQueueItem[];
  loops: readonly DashboardWorkbenchLoopItem[];
  projects: readonly DashboardWorkbenchProject[];
  teams?: readonly DashboardWorkbenchTeam[];
  resources: readonly DashboardWorkbenchResource[];
  signals: readonly DashboardWorkbenchSignal[];
  sessions: readonly DashboardWorkbenchSession[];
}) {
  const [tab, setTab] = useState<"focus" | "queue" | "portfolio">("focus");
  const [queueFilter, setQueueFilter] = useState<"all" | "waiting" | "running">("all");
  const visibleQueue = queue.filter((item) => queueFilter === "all" || item.state === queueFilter);
  const queueCounts = {
    all: queue.length,
    waiting: queue.filter((item) => item.state === "waiting").length,
    running: queue.filter((item) => item.state === "running").length,
  };

  return (
    <div className="dashboard-workbench-layout">
      <div className="dashboard-workbench-main">
        <div className="dashboard-tabs" role="tablist" aria-label="workbench 视图">
          {([
            ["focus", "当前焦点"],
            ["queue", "我的队列"],
            ["portfolio", "项目与团队"],
          ] as const).map(([key, label]) => (
            <button
              key={key}
              type="button"
              role="tab"
              id={`workbench-tab-${key}`}
              aria-controls={`workbench-panel-${key}`}
              aria-selected={tab === key}
              tabIndex={tab === key ? 0 : -1}
              className={tab === key ? "is-active" : undefined}
              onClick={() => setTab(key)}
            >
              {label}
              {key === "queue" && queueCounts.all > 0 ? <em>{queueCounts.all}</em> : null}
            </button>
          ))}
        </div>

        <div className="dashboard-tab-panels">
          <section
            className={`dashboard-tab-panel${tab === "focus" ? " is-active" : ""}`}
            role="tabpanel"
            id="workbench-panel-focus"
            aria-labelledby="workbench-tab-focus"
            hidden={tab !== "focus"}
          >
            {focus ? (
              <section className="dashboard-view-panel dashboard-spotlight">
                <header>
                  <div>
                    <small>当前焦点 · {focus.projectName}</small>
                  </div>
                  <span className={`dashboard-status dashboard-status--${focus.statusTone}`}>{focus.statusLabel}</span>
                </header>
                <h2 className="dashboard-focus-title">
                  <Link href={focus.taskHref}>{focus.title}</Link>
                </h2>
                <div className="dashboard-focus-meta">
                  {focus.meta.map((item) => (
                    <span
                      key={item.key}
                      className={`dashboard-focus-meta__item${item.tone ? ` dashboard-focus-meta__item--${item.tone}` : ""}`}
                    >
                      {item.key === "owner" ? <UserRound aria-hidden="true" /> : null}
                      {item.key === "priority" ? <Flag aria-hidden="true" /> : null}
                      {item.key === "due" ? <CalendarClock aria-hidden="true" /> : null}
                      {item.key === "acceptance" ? <ClipboardCheck aria-hidden="true" /> : null}
                      <span><small>{item.label}</small><strong>{item.value}</strong></span>
                    </span>
                  ))}
                </div>
                <div className="dashboard-focus-decision">
                  <div>
                    <small>{focus.decisionLabel}</small>
                    <span className={`dashboard-status dashboard-status--${focus.decisionCount === "0 项" ? "neutral" : "amber"}`}>
                      {focus.decisionCount}
                    </span>
                  </div>
                  <div className="dashboard-decision-actions">
                    {focus.actions.map((action) => (
                      <Link
                        key={action.key}
                        href={action.href}
                        className={action.tone === "primary"
                          ? "dashboard-primary-button"
                          : `dashboard-secondary-button${action.tone === "danger" ? " dashboard-secondary-button--danger" : ""}`}
                      >
                        {action.label}
                      </Link>
                    ))}
                  </div>
                </div>
                <footer className="dashboard-spotlight-footer">
                  <span>{focus.footerKey} · {focus.footerProgress}</span>
                  <span className="dashboard-spotlight-links">
                    {focus.session ? (
                      <Link href={focus.session.href}>
                        <span className={`dashboard-session-quick__dot dashboard-session-quick__dot--${focus.session.tone}`} />
                        正在会话 · {focus.session.label}
                      </Link>
                    ) : null}
                    <Link href="/tasks">查看全部任务<ArrowRight aria-hidden="true" /></Link>
                  </span>
                </footer>
              </section>
            ) : (
              <section className="dashboard-view-panel">
                <header><div><h2>当前没有打开的任务</h2><small>从任务中心选择一条任务，或先创建一条可跟进的任务。</small></div></header>
                <div className="dashboard-decision-actions">
                  <Link className="dashboard-primary-button" href="/tasks">打开任务中心</Link>
                  <Link className="dashboard-secondary-button" href="/projects">新建项目</Link>
                </div>
              </section>
            )}
          </section>

          {teams.length ? <section className="dashboard-view-panel dashboard-team-workbench" aria-label="团队工作台">
            <header>
              <div><h2>团队工作台</h2><small>专业角色与职责</small></div>
              <Link href="/team">全部团队<ArrowRight aria-hidden="true" /></Link>
            </header>
            <div className="dashboard-team-workbench__grid">
              {teams.slice(0, 3).map((team) => <Link key={team.id} className="dashboard-team-workbench__card" href={`/projects/${encodeURIComponent(team.projectId)}/smart-teams?view=workbench&team=${team.id}`}>
                <span className="dashboard-team-workbench__title"><strong>{team.name}</strong><small>{team.projectName} · {team.publishedVersion ? `已发布 v${team.publishedVersion}` : "未发布"}</small></span>
                <span className="dashboard-team-workbench__roles">{team.roles?.length ? team.roles.map((role) => <span key={role.key}><b>{role.name}</b><em>{role.duties.length ? role.duties.join(" / ") : "职责待配置"}</em></span>) : <span><b>专业角色待配置</b><em>进入团队设计器配置角色与职责</em></span>}</span>
              </Link>)}
            </div>
          </section> : null}

          <section
            className={`dashboard-tab-panel${tab === "queue" ? " is-active" : ""}`}
            role="tabpanel"
            id="workbench-panel-queue"
            aria-labelledby="workbench-tab-queue"
            hidden={tab !== "queue"}
          >
            <section className="dashboard-view-panel">
              <header className="dashboard-workbench-filter-head">
                <div><h2>我的队列</h2><small>等待处理与运行中的事项</small></div>
                <div className="dashboard-filter-row">
                  {([
                    ["all", "全部"],
                    ["waiting", "待处理"],
                    ["running", "运行"],
                  ] as const).map(([key, label]) => (
                    <button
                      key={key}
                      type="button"
                      className={queueFilter === key ? "is-active" : undefined}
                      onClick={() => setQueueFilter(key)}
                    >
                      {label} <em>{queueCounts[key]}</em>
                    </button>
                  ))}
                </div>
              </header>
              {visibleQueue.length > 0 ? (
                <div className="dashboard-queue-list">
                  {visibleQueue.map((item) => (
                    <Link key={item.id} className="dashboard-queue-row" href={item.href} data-queue-state={item.state}>
                      <span className={`dashboard-queue-row__state dashboard-queue-row__state--${item.state}`} aria-hidden="true" />
                      <span className="dashboard-queue-row__body"><strong>{item.title}</strong><small>{item.meta}</small></span>
                      <span className="dashboard-queue-row__owner">{item.owner}</span>
                      <span className="dashboard-queue-row__time">{item.time}</span>
                      <ChevronRight aria-hidden="true" />
                    </Link>
                  ))}
                </div>
              ) : <p className="dashboard-empty-copy">这个筛选下没有事项。</p>}
              <Link className="dashboard-panel-footer" href="/tasks">打开任务中心<ArrowRight aria-hidden="true" /></Link>
            </section>
          </section>

          <section
            className={`dashboard-tab-panel${tab === "portfolio" ? " is-active" : ""}`}
            role="tabpanel"
            id="workbench-panel-portfolio"
            aria-labelledby="workbench-tab-portfolio"
            hidden={tab !== "portfolio"}
          >
            <section className="dashboard-view-panel">
              <header>
                <div><h2>项目与团队</h2><small>进度、负载与风险</small></div>
                <Link href="/projects">项目空间</Link>
              </header>
              <div className="dashboard-split-panel">
                <div>
                  <strong className="dashboard-subhead">项目进度</strong>
                  <div className="dashboard-project-list">
                    {projects.length > 0 ? projects.map((project) => (
                      <Link
                        key={project.id}
                        className={`dashboard-project-row${project.risk ? " dashboard-project-row--risk" : ""}`}
                        href={project.href}
                      >
                        <span className="dashboard-project-row__head"><strong>{project.name}</strong><em>{project.progressLabel}</em></span>
                        <span className="dashboard-progress"><i style={{ width: `${project.progressWidth}%` }} /></span>
                        {project.risk ? (
                          <span className="dashboard-project-row__risk"><TriangleAlert aria-hidden="true" />{project.risk}</span>
                        ) : null}
                      </Link>
                    )) : <p className="dashboard-empty-copy">当前空间还没有项目。</p>}
                  </div>
                </div>
                <div>
                  <strong className="dashboard-subhead">团队工作台</strong>
                  <div className="dashboard-resolution-team-list">
                    {teams.length > 0 ? teams.map((team) => (
                      <Link key={team.id} className="dashboard-project-row" href={`/projects/${encodeURIComponent(team.projectId)}/smart-teams?view=workbench&team=${team.id}`}>
                        <span className="dashboard-project-row__head">
                          <strong>{team.name}</strong>
                          <em>{team.publishedVersion ? `v${team.publishedVersion}` : "未发布"}</em>
                        </span>
                        <small>{team.projectName}</small>
                      </Link>
                    )) : <p className="dashboard-empty-copy">还没有团队；到「团队」创建或从模板开始。</p>}
                  </div>
                  <strong className="dashboard-subhead">团队与自动化</strong>
                  <div className="dashboard-resource-list">
                    {resources.map((resource) => (
                      <Link key={resource.key} className="dashboard-resource" href={resource.href}>
                        <span className="dashboard-resource__icon"><ResourceIcon resourceKey={resource.key} /></span>
                        <span className="dashboard-resource__body"><strong>{resource.label}</strong><small>{resource.meta}</small></span>
                        <span className="dashboard-resource__value">{resource.value}</span>
                        <ChevronRight aria-hidden="true" />
                      </Link>
                    ))}
                  </div>
                </div>
              </div>
            </section>
          </section>
        </div>
      </div>

      <aside className="dashboard-workbench-side" aria-label="工作台侧栏">
        <section className="dashboard-signal-group" aria-label="行动信号">
          <div className="dashboard-signal-group__head"><Activity aria-hidden="true" /><span>行动信号</span></div>
          <div className="dashboard-signal-row">
            {signals.map((signal) => (
              <Link key={signal.key} className={`dashboard-signal dashboard-signal--${signal.tone}`} href={signal.href}>
                <span className="dashboard-signal__icon"><SignalIcon signalKey={signal.key} /></span>
                <span className="dashboard-signal__copy">{signal.label}</span>
                <strong className="dashboard-signal__value">{signal.count}</strong>
                <span className="dashboard-signal__arrow"><ArrowRight aria-hidden="true" /></span>
              </Link>
            ))}
          </div>
        </section>

        <section className="dashboard-session-quick" aria-label="在线会话快速跳转">
          <div className="dashboard-session-quick__head">
            <MonitorPlay aria-hidden="true" />
            <span>在线会话</span>
            <strong>{sessions.length}</strong>
          </div>
          <div className="dashboard-session-quick__list">
            {sessions.length > 0 ? sessions.slice(0, 3).map((session) => (
              <Link key={session.id} href={session.href}>
                <span className={`dashboard-session-quick__dot dashboard-session-quick__dot--${session.tone}`} />
                <span><strong>{session.title}</strong><small>{session.meta}</small></span>
                <em>{session.duration}</em>
              </Link>
            )) : <p className="dashboard-empty-copy">当前没有进行中的会话。</p>}
          </div>
          <Link className="dashboard-session-quick__all" href="/agents">全部会话<ArrowRight aria-hidden="true" /></Link>
        </section>
      </aside>
    </div>
  );
}
