"use client";

import * as Dialog from "@radix-ui/react-dialog";
import { Building2, ChevronDown, ChevronRight, Mail, Menu, RadioTower, UsersRound, X } from "lucide-react";
import Link from "next/link";
import type { ReactNode } from "react";
import type {
  WorkbenchCompanySettingsContext,
  WorkbenchSettingsContext,
} from "../../lib/workbench/workbench-settings-context";

export type CompanySettingsNavKey = "overview" | "members" | "integrations" | "gateways" | "plugins" | "automations" | "marketplace";

function CompanyNavigation({
  activeKey,
  context,
}: {
  activeKey: CompanySettingsNavKey;
  context: WorkbenchCompanySettingsContext;
}) {
  const items = [
    { key: "overview" as const, label: "概览与资料", href: `/companies/${context.company.id}`, icon: Building2 },
    { key: "members" as const, label: "成员与角色", href: `/companies/${context.company.id}/members`, icon: UsersRound },
    ...(context.membership.canManageIntegrations
      ? [{ key: "integrations" as const, label: "公司集成", href: `/companies/${context.company.id}/integrations`, icon: Mail }]
      : []),
    ...(context.membership.canManageIntegrations
      // 指向可写的运维页；旧 /companies/:id/gateways 只做只读重定向，写操作全在运维页。
      ? [{ key: "gateways" as const, label: "执行网关", href: `/companies/${context.company.id}/gateway-operations`, icon: RadioTower }]
      : []),
  ];

  return (
    <nav aria-label="公司设置导航" className="dashboard-settings-nav__links">
      <div className="dashboard-settings-nav__group">
        <span>公司</span>
        {items.map((item) => {
        const Icon = item.icon;
        const active = item.key === activeKey;
        return (
          <Link
            key={item.key}
            href={item.href}
            aria-current={active ? "page" : undefined}
          >
            <Icon size={16} aria-hidden="true" />
            {item.label}
            {active ? <ChevronRight className="dashboard-settings-nav__caret" size={14} aria-hidden="true" /> : null}
          </Link>
        );
      })}
      </div>
    </nav>
  );
}

function CompanyIdentity({
  context,
  companies,
}: {
  context: WorkbenchCompanySettingsContext;
  companies: WorkbenchSettingsContext["companies"];
}) {
  return (
    <div className="dashboard-settings-nav__group">
      <span>当前公司</span>
      <Link href={`/companies/${context.company.id}`} aria-current="page">
        <Building2 size={16} aria-hidden="true" />
        {context.company.name}
        <em className="dashboard-settings-nav__role">{context.membership.role}</em>
      </Link>
      <details>
        <summary className="dashboard-settings-nav__switch">
          切换公司
          <ChevronDown className="ml-auto transition-transform group-open:rotate-180 motion-reduce:transition-none" size={14} aria-hidden="true" />
        </summary>
        <div>
          {companies.map((company) => (
            <Link key={company.id} href={`/companies/${company.id}`}>
              {company.name} · {company.role}
            </Link>
          ))}
        </div>
      </details>
    </div>
  );
}

function CompanySettingsSidebar({ activeKey, context, companies }: {
  activeKey: CompanySettingsNavKey;
  context: WorkbenchCompanySettingsContext;
  companies: WorkbenchSettingsContext["companies"];
}) {
  return (
    <>
      <CompanyIdentity context={context} companies={companies} />
      <CompanyNavigation activeKey={activeKey} context={context} />
      <div className="dashboard-settings-nav__group">
        <Link href="/settings/companies" className="dashboard-settings-link">返回公司列表</Link>
      </div>
    </>
  );
}

export function CompanySettingsLayout({
  activeKey,
  context,
  companies,
  children,
}: {
  activeKey: CompanySettingsNavKey;
  context: WorkbenchCompanySettingsContext;
  companies: WorkbenchSettingsContext["companies"];
  children?: ReactNode;
}) {
  return (
    <div className="dashboard-settings-layout" data-settings-workspace="">
      <aside className="dashboard-view-panel dashboard-settings-nav" data-settings-nav="">
        <div className="dashboard-settings-nav__desktop">
          <CompanySettingsSidebar activeKey={activeKey} context={context} companies={companies} />
        </div>
      </aside>
      <div className="lg:hidden">
        <Dialog.Root>
          <Dialog.Trigger asChild>
            <button type="button" className="dashboard-filter-button">
              <Menu size={17} aria-hidden="true" />
              <span>{context.company.name} · {context.membership.role}</span>
              <ChevronRight className="ml-auto" size={16} aria-hidden="true" />
            </button>
          </Dialog.Trigger>
          <Dialog.Portal>
            <Dialog.Overlay className="fixed inset-0 z-50 bg-[#17233a]/40 motion-reduce:transition-none" />
            <Dialog.Content className="dashboard-settings-drawer">
              <div className="dashboard-settings-drawer__head">
                <div>
                  <Dialog.Title>公司设置</Dialog.Title>
                  <Dialog.Description>切换公司和公司设置页面</Dialog.Description>
                </div>
                <Dialog.Close className="dashboard-icon-button" aria-label="关闭公司设置导航"><X size={17} aria-hidden="true" /></Dialog.Close>
              </div>
              <Dialog.Close asChild>
                <div>
                  <CompanySettingsSidebar activeKey={activeKey} context={context} companies={companies} />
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
