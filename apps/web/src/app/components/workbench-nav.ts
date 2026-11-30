// Nav plan carried over from the reviewed 2026M10 workbench sample: one flat
// rail of 11 menus. Online sessions and Loop runs are no longer separate rail
// entries; they are tabs inside the Agent and Loop centers.
export const WORKBENCH_NAV_ITEMS = [
  {
    href: "/dashboard",
    label: "我的工作台",
    compactLabel: "首页",
    key: "workbench",
    icon: "home",
  },
  {
    href: "/tasks",
    label: "任务中心",
    compactLabel: "任务",
    key: "tasks",
    icon: "tasks",
  },
  {
    href: "/conversations",
    label: "会话工作台",
    compactLabel: "会话",
    key: "conversations",
    icon: "message",
  },
  {
    href: "/notifications",
    label: "通知中心",
    compactLabel: "提醒",
    key: "notifications",
    icon: "bell",
  },
  {
    href: "/projects",
    label: "项目空间",
    compactLabel: "项目",
    key: "projects",
    icon: "folder",
  },
  {
    href: "/plugins",
    label: "扩展中心",
    compactLabel: "扩展",
    key: "plugins",
    icon: "puzzle",
  },
  {
    href: "/team",
    label: "智能团队",
    compactLabel: "团队",
    key: "team",
    icon: "users",
  },
  {
    href: "/documents",
    label: "文档中心",
    compactLabel: "文档",
    key: "documents",
    icon: "book",
  },
  {
    href: "/reports",
    label: "报表复盘",
    compactLabel: "报表",
    key: "reports",
    icon: "chart",
  },
  {
    href: "/templates",
    label: "模板库",
    compactLabel: "模板",
    key: "templates",
    icon: "layers",
  },
  {
    href: "/settings/account",
    label: "设置",
    compactLabel: "设置",
    key: "settings",
    icon: "settings",
  },
] as const;

// The reviewed sample renders one ungrouped rail; the group wrapper stays so the
// mobile drawer and older layouts keep a single source of ordering.
export const WORKBENCH_NAV_GROUPS = [
  { key: "workbench", label: "", items: WORKBENCH_NAV_ITEMS.map((item) => item.key) },
] as const;

export type WorkbenchNavGroup = (typeof WORKBENCH_NAV_GROUPS)[number];

export type WorkbenchNavItem = (typeof WORKBENCH_NAV_ITEMS)[number];
export type WorkbenchNavKey = WorkbenchNavItem["key"];

// Routes that used to own a rail entry now highlight the menu that contains
// them as a tab, matching the reviewed information architecture.
export const WORKBENCH_NAV_ALIASES: Readonly<Record<string, WorkbenchNavKey>> = {
  "live-sessions": "team",
  "loop-runs": "team",
  "loops": "team",
};
