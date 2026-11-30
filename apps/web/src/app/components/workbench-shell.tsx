import Link from "next/link";
import { WorkbenchNavigationLink } from "./workbench-navigation-link";
import type { ReactNode } from "react";
import "./dashboard.css";
import { WORKBENCH_NAV_ITEMS, WORKBENCH_NAV_ALIASES, type WorkbenchNavKey } from "./workbench-nav";
import { WEB_BUILD_VERSION } from "../../lib/build-version";
import { getWorkbenchShellEyebrow } from "../../lib/workbench/workbench-shell-copy";
import {
  WorkbenchHeaderActions,
  WorkbenchMobileDrawer,
  WorkbenchQuickCreate,
  WorkbenchSearch,
  WorkbenchSpaceMenu,
} from "./workbench-chrome";
import type { WorkbenchProjectOverview } from "../../lib/workbench/workbench-projects";
import type { TaskCreateSpaceOption } from "./tasks/task-create-dialog";
import type { WorkbenchUserSpaceFilter } from "./workbench-space-switcher";
import { WorkbenchNavIcon } from "./workbench-icons";
import { resolveClientDownloadHrefFromEnv } from "../../lib/workbench/workbench-client-download";

const WORKBENCH_SOURCE_REPOSITORY_URL = "https://github.com/humanThreads/humanthread";

interface WorkbenchAppShellProps {
  activeKey: WorkbenchNavKey | (typeof WORKBENCH_NAV_ALIASES)[keyof typeof WORKBENCH_NAV_ALIASES] | string;
  title: string;
  /** The reviewed menu pages carry no subtitle; deep pages may still pass one. */
  subtitle?: string;
  contentMode?: "page" | "workspace";
  /** The reviewed sample narrows the page header on the documents/templates menus. */
  compact?: boolean;
  /** Full-height workbenches (for example task conversations) keep their own header. */
  hidePageHeader?: boolean;
  children?: ReactNode;
  aside?: ReactNode;
  actions?: ReactNode;
  loginName?: string | null;
  loginEmail?: string | null;
  loginAvatarSrc?: string | null;
  sourceRepositoryUrl?: string | null;
  spaceLabel?: string | null;
  selectedSpaceKey?: string;
  spaceFilters?: WorkbenchUserSpaceFilter[];
  spaceSwitchPath?: string;
  notificationUnreadCount?: number;
  quickCreateSpaces?: TaskCreateSpaceOption[];
  quickCreateInitialSpaceId?: string;
  quickCreateProjects?: WorkbenchProjectOverview[];
  quickCreateSelectedProjectId?: string;
}

export function WorkbenchAppShell({
  activeKey,
  title,
  subtitle = "",
  contentMode = "page",
  compact = false,
  hidePageHeader = false,
  children,
  actions,
  loginName = null,
  loginEmail = null,
  loginAvatarSrc = null,
  sourceRepositoryUrl,
  selectedSpaceKey,
  spaceFilters = [],
  spaceSwitchPath,
  notificationUnreadCount = 0,
  quickCreateSpaces = [],
  quickCreateInitialSpaceId,
  quickCreateProjects = [],
  quickCreateSelectedProjectId,
}: WorkbenchAppShellProps) {
  const resolvedActiveKey = (WORKBENCH_NAV_ALIASES[activeKey] ?? activeKey) as string;
  const taskCreateSpaces = quickCreateSpaces.length > 0
    ? quickCreateSpaces
    : spaceFilters.flatMap((filter) => filter.spaceId && filter.ownerType ? [{
        id: filter.spaceId,
        name: filter.label,
        type: filter.ownerType,
      }] : []);
  const taskCreateInitialSpaceId = quickCreateInitialSpaceId
    ?? spaceFilters.find((filter) => filter.key === selectedSpaceKey)?.spaceId
    ?? undefined;
  const repositoryUrl = sourceRepositoryUrl?.trim() || WORKBENCH_SOURCE_REPOSITORY_URL;
  const drawerItems = WORKBENCH_NAV_ITEMS.map((item) => ({
    key: item.key,
    href: item.href,
    label: item.label,
    icon: item.icon,
  }));

  return (
    <div className="ht-dashboard" data-material="clear" data-page="dashboard">
      <main className="dashboard-page">
        <header className="dashboard-global-header">
          <div className="dashboard-global-header__inner">
            <WorkbenchMobileDrawer items={drawerItems} activeKey={resolvedActiveKey} />
            <Link className="dashboard-global-brand" href="/dashboard" aria-label="HumanThread 工作台">
              {/* eslint-disable-next-line @next/next/no-img-element -- brand mark is a static svg asset */}
              <img src="/brand/humanthread-mark.svg" alt="" width={28} height={28} />
              <span><strong>HumanThread</strong><small>Workbench</small></span>
            </Link>
            <WorkbenchSpaceMenu
              {...(selectedSpaceKey ? { selectedSpaceKey } : {})}
              spaceFilters={spaceFilters}
              {...(spaceSwitchPath ? { spaceSwitchPath } : {})}
            />
            <WorkbenchSearch />
            <div className="dashboard-global-actions">
              <WorkbenchQuickCreate
                spaces={taskCreateSpaces}
                {...(taskCreateInitialSpaceId ? { initialSpaceId: taskCreateInitialSpaceId } : {})}
                projects={quickCreateProjects}
                {...(quickCreateSelectedProjectId ? { selectedProjectId: quickCreateSelectedProjectId } : {})}
              />
              <WorkbenchHeaderActions
                sourceRepositoryUrl={repositoryUrl}
                clientDownloadHref={resolveClientDownloadHrefFromEnv()}
                notificationUnreadCount={notificationUnreadCount}
                loginName={loginName}
                loginEmail={loginEmail}
                loginAvatarSrc={loginAvatarSrc}
                roleLabel={spaceFilters.find((filter) => filter.key === selectedSpaceKey)?.role ?? null}
              />
            </div>
          </div>
        </header>

        <div className="dashboard-layout">
          <aside className="dashboard-rail" aria-label="工作台导航">
            <nav className="dashboard-rail-nav">
              <div className="dashboard-rail-group">
                {WORKBENCH_NAV_ITEMS.map((item) => {
                  const isActive = item.key === resolvedActiveKey;
                  return (
                    <WorkbenchNavigationLink
                      key={item.key}
                      href={item.href}
                      active={isActive}
                      className={isActive ? "is-active" : undefined}
                      aria-current={isActive ? "page" : undefined}
                    >
                      <WorkbenchNavIcon name={item.icon} active={isActive} />
                      <span>{item.compactLabel}</span>
                    </WorkbenchNavigationLink>
                  );
                })}
              </div>
            </nav>
            <span className="dashboard-rail-version">{WEB_BUILD_VERSION}</span>
          </aside>

          <section className={`${compact ? "dashboard-workspace dashboard-workspace--compact" : "dashboard-workspace"}${hidePageHeader ? " dashboard-workspace--no-header" : ""}`}>
            {hidePageHeader ? null : <header className="dashboard-page-header">
              <div className="dashboard-page-heading">
                <small id="dashboard-page-eyebrow">{getWorkbenchShellEyebrow(activeKey)}</small>
                <div className="dashboard-page-title-row">
                  <h1>{title}</h1>
                </div>
                {/* The reviewed pages keep this element even when empty: its
                    margin is part of the header rhythm. */}
                <p id="dashboard-page-subtitle">{subtitle.trim()}</p>
              </div>
              {actions ? <div className="dashboard-page-actions">{actions}</div> : null}
            </header>}
            <div className="dashboard-view" data-workbench-content-mode={contentMode} data-workbench-content="">
              {children}
            </div>
          </section>
        </div>
      </main>
    </div>
  );
}

export const WorkbenchShell = WorkbenchAppShell;
