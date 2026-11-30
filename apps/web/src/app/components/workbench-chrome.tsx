"use client";

import * as DropdownMenu from "@radix-ui/react-dropdown-menu";
import {
  Check,
  ChevronDown,
  CircleHelp,
  Download,
  LogOut,
  Menu,
  Plus,
  Search,
  Settings,
  X,
} from "lucide-react";
import Link from "next/link";
import { WorkbenchNavigationLink } from "./workbench-navigation-link";
import { useEffect, useRef, useState, useSyncExternalStore, useTransition } from "react";
import { createPortal } from "react-dom";
import type { WorkbenchCompanyFilter } from "../../lib/workbench/workbench-companies";
import {
  buildWorkbenchSpaceHref,
  getWorkbenchMenuSelectedSpaceKey,
  getWorkbenchSpaceFiltersForMenu,
} from "../../lib/workbench/workbench-space-filters";
import { logoutWorkbenchAction, switchWorkbenchSpaceAction } from "../workbench/actions";
import { TaskCreateDialog, type TaskCreateSpaceOption } from "./tasks/task-create-dialog";
import { WorkbenchGatewayEntry } from "./workbench-gateway-entry";
import { WorkbenchNotificationButton } from "./workbench-notification-button";
import { GitHubIcon, WorkbenchNavIcon, type WorkbenchNavIconName } from "./workbench-icons";
import type { WorkbenchProjectOverview } from "../../lib/workbench/workbench-projects";
import { WEB_BUILD_VERSION } from "../../lib/build-version";

const WORKBENCH_SOURCE_REPOSITORY_URL = "https://github.com/humanThreads/humanthread";
const subscribeToClient = () => () => {};
const getClientSnapshot = () => true;
const getServerSnapshot = () => false;

function formatSpaceMeta(filter: WorkbenchCompanyFilter): string {
  if (filter.ownerType === null) return "汇总全部空间";
  if (filter.ownerType === "personal") return "仅自己可见";
  return filter.role ? `公司 · ${filter.role}` : "公司空间";
}

export function WorkbenchSpaceMenu({
  selectedSpaceKey,
  spaceFilters = [],
  spaceSwitchPath,
}: {
  selectedSpaceKey?: string;
  spaceFilters?: WorkbenchCompanyFilter[];
  spaceSwitchPath?: string;
}) {
  const [open, setOpen] = useState(false);
  const [pending, startTransition] = useTransition();
  const [error, setError] = useState<string | null>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const options = spaceFilters.length > 0 ? getWorkbenchSpaceFiltersForMenu({ userCompanyFilters: spaceFilters }) : [];
  const activeKey = getWorkbenchMenuSelectedSpaceKey({ filters: options, selectedKey: selectedSpaceKey });
  const active = options.find((filter) => filter.key === activeKey);

  // The reviewed sample keeps the switcher menu open-state explicit: the trigger
  // owns focus, outside clicks and Escape close it, and arrows walk the options.
  useEffect(() => {
    if (!open) return;

    const selected = menuRef.current?.querySelector<HTMLButtonElement>('[role="option"][aria-selected="true"]');
    (selected ?? menuRef.current?.querySelector<HTMLButtonElement>('[role="option"]'))?.focus();

    function onDocumentClick(event: MouseEvent) {
      if (!(event.target instanceof Element)) {
        setOpen(false);
        return;
      }
      if (!containerRef.current?.contains(event.target)) setOpen(false);
    }

    function onKeyDown(event: KeyboardEvent) {
      if (event.key === "Escape") {
        event.preventDefault();
        setOpen(false);
        triggerRef.current?.focus();
        return;
      }
      if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
      const items = [...(menuRef.current?.querySelectorAll<HTMLButtonElement>('[role="option"]') ?? [])];
      if (items.length === 0) return;
      const current = items.indexOf(document.activeElement as HTMLButtonElement);
      const next = event.key === "Home"
        ? 0
        : event.key === "End"
          ? items.length - 1
          : event.key === "ArrowDown"
            ? (current + 1) % items.length
            : (current - 1 + items.length) % items.length;
      event.preventDefault();
      items[next]?.focus();
    }

    document.addEventListener("click", onDocumentClick);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("click", onDocumentClick);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [open]);

  function close({ focusTrigger = false } = {}) {
    setOpen(false);
    if (focusTrigger) triggerRef.current?.focus();
  }

  function select(filter: WorkbenchCompanyFilter) {
    if (pending) return;
    if (filter.key === activeKey) {
      close({ focusTrigger: true });
      return;
    }
    setError(null);
    startTransition(async () => {
      try {
        const formData = new FormData();
        formData.set("spaceKey", filter.key);
        const result = await switchWorkbenchSpaceAction(formData);
        if (!result.ok) {
          setError(result.error ?? "工作空间切换失败，请重试");
          return;
        }
        setOpen(false);
        if (spaceSwitchPath) window.location.assign(buildWorkbenchSpaceHref(spaceSwitchPath, filter));
        else window.location.reload();
      } catch {
        setError("工作空间切换失败，请重试");
      }
    });
  }

  if (!active) {
    return (
      <div className="dashboard-space" ref={containerRef}>
        <button className="dashboard-space-switcher" type="button" disabled aria-label="暂无可用工作空间">
          <span className="dashboard-space-dot" aria-hidden="true" />
          <span><small>当前空间</small><strong>暂无可用空间</strong></span>
          <ChevronDown aria-hidden="true" />
        </button>
      </div>
    );
  }

  return (
    <div className="dashboard-space" ref={containerRef}>
      <button
        ref={triggerRef}
        className="dashboard-space-switcher"
        type="button"
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls="workbench-space-menu"
        aria-label={`切换工作空间，当前为 ${active.label}`}
        onClick={() => setOpen((value) => !value)}
      >
        <span className="dashboard-space-dot" aria-hidden="true" />
        <span><small>当前空间</small><strong>{active.label}</strong></span>
        <ChevronDown aria-hidden="true" />
      </button>
      <div
        ref={menuRef}
        id="workbench-space-menu"
        className="dashboard-space-menu"
        role="listbox"
        aria-label="切换空间"
        hidden={!open}
      >
        {options.map((filter) => {
          const selected = filter.key === activeKey;
          return (
            <button
              key={filter.key}
              type="button"
              role="option"
              aria-selected={selected}
              disabled={pending}
              onClick={() => select(filter)}
            >
              <span>
                <strong>{filter.label}</strong>
                <small>{formatSpaceMeta(filter)}</small>
              </span>
              <Check aria-hidden="true" />
            </button>
          );
        })}
        {error ? <p className="dashboard-space-menu__error">{error}</p> : null}
      </div>
    </div>
  );
}

export function WorkbenchQuickCreate({
  spaces = [],
  initialSpaceId,
  projects = [],
  selectedProjectId,
}: {
  spaces?: TaskCreateSpaceOption[];
  initialSpaceId?: string;
  projects?: WorkbenchProjectOverview[];
  selectedProjectId?: string;
}) {
  const [open, setOpen] = useState(false);
  const taskProjects = projects.flatMap((project) => project.spaceId
    ? [{ id: project.id, name: project.name, spaceId: project.spaceId, milestones: project.milestones }]
    : []);

  return (
    <>
      <button
        className="dashboard-header-icon"
        type="button"
        aria-label="快速创建"
        title="快速创建"
        data-quick-create=""
        onClick={() => setOpen(true)}
      >
        <Plus aria-hidden="true" />
      </button>
      <TaskCreateDialog
        open={open}
        spaces={spaces}
        projects={taskProjects}
        {...(initialSpaceId ? { initialSpaceId } : {})}
        {...(selectedProjectId ? { initialProjectId: selectedProjectId } : {})}
        onOpenChange={setOpen}
        onCreated={({ taskId }) => {
          window.location.assign(`/tasks/${encodeURIComponent(taskId)}`);
        }}
      />
    </>
  );
}

export function WorkbenchHeaderActions({
  sourceRepositoryUrl,
  clientDownloadHref,
  notificationUnreadCount,
  loginName,
  loginEmail,
  loginAvatarSrc,
  roleLabel,
}: {
  sourceRepositoryUrl: string;
  clientDownloadHref: string;
  notificationUnreadCount: number;
  loginName: string | null;
  loginEmail: string | null;
  loginAvatarSrc?: string | null;
  roleLabel?: string | null;
}) {
  const displayName = loginName?.trim() || loginEmail?.split("@")[0] || "当前账号";
  const initial = displayName.charAt(0).toUpperCase();
  // The reviewed header shows the account's role under the name, not the email.
  const secondary = roleLabel?.trim() || "项目成员";

  return (
    <>
      <Link className="dashboard-header-icon dashboard-header-icon--github" href={sourceRepositoryUrl} target="_blank" rel="noreferrer noopener" aria-label="GitHub 开源仓库">
        <GitHubIcon />
      </Link>
      <Link className="dashboard-header-icon dashboard-header-icon--help" href="/help" aria-label="帮助中心">
        <CircleHelp aria-hidden="true" />
      </Link>
      <WorkbenchGatewayEntry />
      <WorkbenchNotificationButton initialUnreadCount={notificationUnreadCount} />
      <DropdownMenu.Root>
        <DropdownMenu.Trigger asChild>
          <button className="dashboard-user-button" type="button" aria-label="账号菜单">
            {loginAvatarSrc ? (
              // eslint-disable-next-line @next/next/no-img-element -- avatar comes from the session record
              <img className="dashboard-user-avatar" src={loginAvatarSrc} alt="" />
            ) : (
              <span className="dashboard-user-avatar" aria-hidden="true">{initial}</span>
            )}
            <span><strong>{displayName}</strong><small>{secondary}</small></span>
            <ChevronDown aria-hidden="true" />
          </button>
        </DropdownMenu.Trigger>
        <DropdownMenu.Portal>
          <DropdownMenu.Content align="end" sideOffset={8} className="z-[90] min-w-[200px] rounded-lg border border-[#ccd5e1] bg-white p-1.5 text-sm shadow-[0_12px_32px_rgba(31,35,58,0.16)] outline-none">
            <DropdownMenu.Item asChild>
              <Link className="block rounded-md px-3 py-2 text-[#17233a] outline-none data-[highlighted]:bg-[#f2f5fa]" href="/settings/account">
                <Settings className="mr-2 inline h-4 w-4" aria-hidden="true" />账号设置
              </Link>
            </DropdownMenu.Item>
            <DropdownMenu.Item asChild>
              <Link className="block rounded-md px-3 py-2 text-[#17233a] outline-none data-[highlighted]:bg-[#f2f5fa]" href={clientDownloadHref}>
                <Download className="mr-2 inline h-4 w-4" aria-hidden="true" />下载客户端
              </Link>
            </DropdownMenu.Item>
            <DropdownMenu.Separator className="my-1 h-px bg-[#dde4ee]" />
            <DropdownMenu.Item asChild>
              <form action={logoutWorkbenchAction}>
                <button type="submit" className="flex w-full items-center rounded-md px-3 py-2 text-left text-[#cf222e] outline-none data-[highlighted]:bg-[#fff5f5]">
                  <LogOut className="mr-2 inline h-4 w-4" aria-hidden="true" />退出登录
                </button>
              </form>
            </DropdownMenu.Item>
          </DropdownMenu.Content>
        </DropdownMenu.Portal>
      </DropdownMenu.Root>
    </>
  );
}

export function WorkbenchMobileDrawer({
  items,
  activeKey,
}: {
  items: readonly { key: string; href: string; label: string; icon: WorkbenchNavIconName }[];
  activeKey: string;
}) {
  const [open, setOpen] = useState(false);
  const mounted = useSyncExternalStore(subscribeToClient, getClientSnapshot, getServerSnapshot);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);
  const activeLabel = items.find((item) => item.key === activeKey)?.label ?? "当前页面";

  // The reviewed sample drives the drawer from `data-sidebar` on the page root,
  // which is what its stylesheet animates and overlays.
  useEffect(() => {
    const root = document.querySelector<HTMLElement>(".ht-dashboard");
    if (!root) return;
    root.setAttribute("data-sidebar", open ? "open" : "closed");
    const previousOverflow = document.body.style.overflow;
    if (open) document.body.style.overflow = "hidden";
    return () => {
      root.setAttribute("data-sidebar", "closed");
      document.body.style.overflow = previousOverflow;
    };
  }, [open]);

  useEffect(() => {
    if (!open) return;
    closeRef.current?.focus();

    function onKeyDown(event: KeyboardEvent) {
      if (event.key !== "Escape") return;
      event.preventDefault();
      setOpen(false);
      triggerRef.current?.focus();
    }

    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [open]);

  function close() {
    setOpen(false);
    triggerRef.current?.focus();
  }

  return (
    <>
      <button
        ref={triggerRef}
        className="dashboard-menu-button"
        type="button"
        aria-expanded={open}
        aria-label={`打开工作台导航，当前栏目为${activeLabel}`}
        onClick={() => setOpen(true)}
      >
        <Menu aria-hidden="true" />
      </button>
      {mounted ? createPortal(
        <div className="dashboard-mobile-layer" data-open={open}>
          <button
            className="dashboard-mobile-backdrop"
            type="button"
            aria-label="关闭工作台导航遮罩"
            tabIndex={open ? 0 : -1}
            onClick={close}
          />
          <aside
            className="dashboard-mobile-drawer"
            role="dialog"
            aria-modal="true"
            aria-label="工作台导航"
            aria-hidden={!open}
            inert={!open}
          >
            <div className="dashboard-mobile-drawer__head">
              <strong>工作台导航</strong>
              <button ref={closeRef} type="button" aria-label="关闭工作台导航" onClick={close}>
                <X aria-hidden="true" />
              </button>
            </div>
            <nav aria-label="移动端工作台导航">
              <div className="dashboard-mobile-group">
                {items.map((item) => (
                  <WorkbenchNavigationLink
                    key={item.key}
                    href={item.href}
                    active={item.key === activeKey}
                    aria-current={item.key === activeKey ? "page" : undefined}
                    className={item.key === activeKey ? "is-active" : undefined}
                    onClick={close}
                  >
                    <WorkbenchNavIcon name={item.icon} active={item.key === activeKey} />
                    <span>{item.label}</span>
                  </WorkbenchNavigationLink>
                ))}
              </div>
              <div className="dashboard-mobile-extra">
                <Link href="/help" onClick={close}>
                  <CircleHelp aria-hidden="true" />
                  帮助中心
                </Link>
                <a href={WORKBENCH_SOURCE_REPOSITORY_URL} target="_blank" rel="noreferrer noopener">
                  <GitHubIcon />
                  GitHub 开源仓库
                </a>
              </div>
            </nav>
            <span className="dashboard-rail-version">{WEB_BUILD_VERSION}</span>
          </aside>
        </div>,
        document.body,
      ) : null}
    </>
  );
}

export function WorkbenchSearch() {
  return (
    <form className="dashboard-search-form" action="/search" method="get" role="search">
      <label className="dashboard-search">
        <Search aria-hidden="true" />
        <input
          type="search"
          name="q"
          placeholder="搜索任务、项目、文档…"
          aria-label="全局搜索"
        />
      </label>
    </form>
  );
}
