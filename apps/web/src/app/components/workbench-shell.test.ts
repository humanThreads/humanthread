import { describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { createElement } from "react";
import { WORKBENCH_NAV_ALIASES, WORKBENCH_NAV_GROUPS, WORKBENCH_NAV_ITEMS } from "./workbench-nav";
import { getWorkbenchShellEyebrow } from "../../lib/workbench/workbench-shell-copy";
import {
  WorkbenchAppShell,
  WorkbenchShell,
} from "./workbench-shell";
import { WorkbenchUserMenu } from "./workbench-user-menu";
import packageManifest from "../../../package.json";
vi.mock("next/navigation", () => ({
  useRouter: () => ({ refresh: vi.fn() }),
  usePathname: () => "/dashboard",
}));

function renderShell(overrides: Record<string, unknown> = {}) {
  return renderToStaticMarkup(
    createElement(WorkbenchAppShell, {
      activeKey: "workbench",
      title: "我的工作台",
      subtitle: "当前线程",
      loginEmail: "owner@example.com",
      ...overrides,
    }),
  );
}

describe("workbench shell navigation", () => {
  it("renders the reviewed single flat rail (11 entries)", () => {
    expect(WORKBENCH_NAV_GROUPS).toHaveLength(1);
    // 2026-11-22 起主导航 11 项：会话工作台取代旧的 Agent 中心入口，
    // 「团队协作」改名「智能团队」，Loop 退役到只读历史页。
    expect(WORKBENCH_NAV_ITEMS.map((item) => item.compactLabel)).toEqual([
      "首页",
      "任务",
      "会话",
      "提醒",
      "项目",
      "扩展",
      "团队",
      "文档",
      "报表",
      "模板",
      "设置",
    ]);
  });

  it("keeps the reviewed workbench routes in order", () => {
    expect(WORKBENCH_NAV_ITEMS.map((item) => item.href)).toEqual([
      "/dashboard",
      "/tasks",
      "/conversations",
      "/notifications",
      "/projects",
      "/plugins",
      "/team",
      "/documents",
      "/reports",
      "/templates",
      "/settings/account",
    ]);
  });

  it("folds sessions and runs into the conversations and team entries", () => {
    expect(WORKBENCH_NAV_ITEMS.map((item) => item.key)).not.toContain("live-sessions");
    expect(WORKBENCH_NAV_ITEMS.map((item) => item.key)).not.toContain("loop-runs");
    expect(WORKBENCH_NAV_ITEMS.map((item) => item.key)).not.toContain("agents");
    expect(WORKBENCH_NAV_ALIASES["live-sessions"]).toBe("team");
    expect(WORKBENCH_NAV_ALIASES["loop-runs"]).toBe("team");
    expect(WORKBENCH_NAV_ALIASES["loops"]).toBe("team");
  });

  it("renders the reviewed global header contract", () => {
    const markup = renderShell({ notificationUnreadCount: 7 });

    expect(markup).toContain('class="ht-dashboard"');
    expect(markup).toContain("dashboard-global-header__inner");
    expect(markup).toContain("dashboard-rail-nav");
    expect(markup).toContain("dashboard-search");
    expect(markup).toContain('action="/search"');
    expect(markup).toContain('aria-label="全局搜索"');
    expect(markup).toContain('aria-label="快速创建"');
    expect(markup).toContain('aria-label="GitHub 开源仓库"');
    expect(markup).toContain('aria-label="帮助中心"');
    // The bell names its unread count for screen readers instead of relying on
    // the visual badge alone.
    expect(markup).toContain('aria-label="通知中心，7 条未读"');
    expect(markup).toContain('data-notification-count="7"');
    expect(markup).toContain('aria-label="账号菜单"');
    // Read the manifest instead of pinning a literal: the shell badge and the
    // package version must never drift apart across version bumps.
    expect(markup).toContain(`Web v${packageManifest.version}`);
  });

  it("shows the reviewed page header with eyebrow, title, subtitle and actions", () => {
    const markup = renderShell({ actions: createElement("a", { href: "/tasks" }, "创建任务") });

    expect(markup).toContain("WORKBENCH");
    expect(markup).toContain("dashboard-page-header");
    expect(markup).toContain("dashboard-page-heading");
    expect(markup).toContain("我的工作台");
    expect(markup).toContain("当前线程");
    expect(markup).toContain("创建任务");
  });

  it("maps every rail entry to its own page eyebrow", () => {
    expect(getWorkbenchShellEyebrow("tasks")).toBe("TASK CENTER");
    expect(getWorkbenchShellEyebrow("conversations")).toBe("CONVERSATIONS");
    expect(getWorkbenchShellEyebrow("settings")).toBe("SETTINGS");
    expect(getWorkbenchShellEyebrow("live-sessions")).toBe("TEAM");
    expect(getWorkbenchShellEyebrow("loop-runs")).toBe("TEAM");
  });

  it("renders the switcher, trunkated space label and avatar", () => {
    const markup = renderShell({
      loginName: "Caoty",
      loginAvatarSrc: "/uploads/avatars/user_owner/avatar.png?v=1",
      spaceLabel: "HumanThread Company With A Very Long Delivery Name",
      selectedSpaceKey: "company_1",
      spaceFilters: [
        { key: "all", label: "全部", companyId: null, ownerType: null },
        { key: "company_1", label: "HumanThread Company With A Very Long Delivery Name", companyId: "company_1", ownerType: "company" },
      ],
    });

    expect(markup).toContain('aria-label="切换工作空间，当前为 HumanThread Company With A Very Long Delivery Name"');
    expect(markup).toContain("dashboard-space-switcher");
    expect(markup).toContain("HumanThread Company With A Very Long Delivery Name");
    expect(markup).toContain("/uploads/avatars/user_owner/avatar.png?v=1");
  });

  it("renders the uploaded avatar through the compatibility user menu", () => {
    const markup = renderToStaticMarkup(
      createElement(WorkbenchUserMenu, {
        email: "caoty@luckydcms.com",
        name: "Caoty",
        avatarSrc: "/uploads/avatars/user_owner/avatar.png?v=1747900800000",
      }),
    );

    expect(markup).toContain("/uploads/avatars/user_owner/avatar.png?v=1747900800000");
  });

  it("keeps WorkbenchShell as a compatibility export", () => {
    expect(WorkbenchShell).toBe(WorkbenchAppShell);
  });

  it("separates page scrolling from the fixed workbench chrome", () => {
    const markup = renderShell();

    expect(markup).toContain("dashboard-workspace");
    expect(markup).toContain("dashboard-view");
    expect(markup).toContain('data-workbench-content-mode="page"');
  });

  it("applies the reviewed compact page header only on compact menus", () => {
    expect(renderShell()).not.toContain("dashboard-workspace--compact");
    expect(renderShell({ compact: true })).toContain("dashboard-workspace--compact");
  });
});
