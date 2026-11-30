"use client";

import * as Dialog from "@radix-ui/react-dialog";
import {
  Building2,
  ChevronRight,
  KeyRound,
  Menu,
  RadioTower,
  ServerCog,
  ShieldCheck,
  SlidersHorizontal,
  UserRound,
  X,
  type LucideIcon,
} from "lucide-react";
import Link from "next/link";
import type { ReactNode } from "react";
import type { WorkbenchSettingsContext } from "../../lib/workbench/workbench-settings-context";

export type SettingsNavKey =
  | "overview"
  | "account"
  | "security"
  | "mcp"
  | "companies"
  | "gateways"
  | "admin";

interface SettingsNavItem {
  href: string;
  label: string;
  key: SettingsNavKey;
  icon: LucideIcon;
}

export interface SettingsNavGroup {
  label: "个人" | "公司" | "平台";
  items: SettingsNavItem[];
}

export const SETTINGS_NAV_ITEMS: readonly SettingsNavItem[] = [
  { href: "/settings/account", label: "个人资料", key: "account", icon: UserRound },
  { href: "/settings/security", label: "安全", key: "security", icon: ShieldCheck },
  { href: "/settings/mcp", label: "MCP 凭据", key: "mcp", icon: KeyRound },
] as const;

export const SETTINGS_COMPANY_NAV_ITEM: SettingsNavItem = {
  href: "/settings/companies",
  label: "公司管理",
  key: "companies",
  icon: Building2,
};

/** 执行网关直达聚合页：不再要求先进入某家公司的设置。 */
export const SETTINGS_GATEWAY_NAV_ITEM: SettingsNavItem = {
  href: "/gateways",
  label: "执行网关",
  key: "gateways",
  icon: RadioTower,
};

export const SETTINGS_ADMIN_NAV_ITEM: SettingsNavItem = {
  href: "/settings/admin",
  label: "平台设置",
  key: "admin",
  icon: ServerCog,
};

export function getSettingsNavigation(
  context: Pick<WorkbenchSettingsContext, "isSiteAdmin"> & {
    companies?: WorkbenchSettingsContext["companies"];
  },
): SettingsNavGroup[] {
  // 执行网关是公司级执行面：没有任何可管理公司时藏起来，避免点进空页。
  const canManageAnyCompany = (context.companies ?? []).some((company) => company.canManage);
  return [
    { label: "个人", items: [...SETTINGS_NAV_ITEMS] },
    {
      label: "公司",
      items: canManageAnyCompany
        ? [SETTINGS_COMPANY_NAV_ITEM, SETTINGS_GATEWAY_NAV_ITEM]
        : [SETTINGS_COMPANY_NAV_ITEM],
    },
    ...(context.isSiteAdmin
      ? [{ label: "平台" as const, items: [SETTINGS_ADMIN_NAV_ITEM] }]
      : []),
  ];
}

function SettingsNavigation({
  activeKey,
  groups,
  onNavigate,
}: {
  activeKey: SettingsNavKey;
  groups: SettingsNavGroup[];
  onNavigate?: () => void;
}) {
  return (
    <nav aria-label="设置导航" className="dashboard-settings-nav__links">
      <Link
        href="/settings"
        {...(onNavigate ? { onClick: onNavigate } : {})}
        aria-current={activeKey === "overview" ? "page" : undefined}
        className="dashboard-settings-nav__overview"
        data-setting-target="overview"
      >
        <SlidersHorizontal size={16} aria-hidden="true" />
        <span>设置总览</span>
      </Link>
      {groups.map((group) => (
        <div key={group.label} className="dashboard-settings-nav__group">
          <span>{group.label}</span>
          {group.items.map((item) => {
            const Icon = item.icon;
            const active = item.key === activeKey;
            return (
              <Link
                key={item.key}
                href={item.href}
                {...(onNavigate ? { onClick: onNavigate } : {})}
                aria-current={active ? "page" : "false"}
                data-setting-target={item.key}
              >
                <Icon size={16} aria-hidden="true" />
                {item.label}
                {active ? <ChevronRight className="dashboard-settings-nav__caret" size={14} aria-hidden="true" /> : null}
              </Link>
            );
          })}
        </div>
      ))}
    </nav>
  );
}

export function SettingsLayout({
  activeKey,
  children,
  context,
  showAdmin = false,
}: {
  activeKey: SettingsNavKey;
  children?: ReactNode;
  context?: WorkbenchSettingsContext;
  showAdmin?: boolean;
}) {
  const groups = getSettingsNavigation({
    isSiteAdmin: context?.isSiteAdmin ?? showAdmin,
    companies: context?.companies ?? [],
  });

  return (
    <div className="dashboard-settings-layout" data-settings-workspace="">
      <aside className="dashboard-view-panel dashboard-settings-nav" data-settings-nav="">
        <div className="dashboard-settings-nav__desktop">
          <SettingsNavigation activeKey={activeKey} groups={groups} />
        </div>
      </aside>

      <div className="lg:hidden">
        <Dialog.Root>
          <Dialog.Trigger asChild>
            <button type="button" className="dashboard-filter-button">
              <Menu size={17} aria-hidden="true" />
              <span>当前设置范围</span>
              <ChevronRight className="ml-auto" size={16} aria-hidden="true" />
            </button>
          </Dialog.Trigger>
          <Dialog.Portal>
            <Dialog.Overlay className="fixed inset-0 z-50 bg-[#17233a]/40 motion-reduce:transition-none" />
            <Dialog.Content className="dashboard-settings-drawer">
              <div className="dashboard-settings-drawer__head">
                <div>
                  <Dialog.Title>设置导航</Dialog.Title>
                  <Dialog.Description>切换个人、公司或平台设置</Dialog.Description>
                </div>
                <Dialog.Close className="dashboard-icon-button" aria-label="关闭设置导航">
                  <X size={17} aria-hidden="true" />
                </Dialog.Close>
              </div>
              <Dialog.Close asChild>
                <div>
                  <SettingsNavigation activeKey={activeKey} groups={groups} />
                </div>
              </Dialog.Close>
            </Dialog.Content>
          </Dialog.Portal>
        </Dialog.Root>
      </div>

      <section className="dashboard-view-panel dashboard-settings-body" data-settings-body="">
        <div className="dashboard-settings-page">{children}</div>
      </section>
    </div>
  );
}
