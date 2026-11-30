import { ArrowRight, Building2, KeyRound, ShieldCheck, UserRound, type LucideIcon } from "lucide-react";
import Link from "next/link";
import { getWorkbenchShellLoginProps } from "../../lib/workbench/workbench-avatar";
import { getWorkbenchCompanyFilters } from "../../lib/workbench/workbench-companies";
import { requireWorkbenchIdentity } from "../../lib/workbench/workbench-route-auth";
import { getWorkbenchSettingsContext } from "../../lib/workbench/workbench-settings-context";
import { getWorkbenchSelectedSpaceFilter } from "../../lib/workbench/workbench-space-filters";
import { SettingsSection } from "../components/settings-form";
import { SettingsLayout } from "../components/settings-layout";
import { WorkbenchShell } from "../components/workbench-shell";

export const dynamic = "force-dynamic";

interface SettingsDestination {
  href: string;
  label: string;
  description: string;
  icon: LucideIcon;
}

const PERSONAL_DESTINATIONS = [
  { href: "/settings/account", label: "个人资料", description: "头像、姓名与账号事实", icon: UserRound },
  { href: "/settings/security", label: "安全设置", description: "修改当前账号密码", icon: ShieldCheck },
  { href: "/settings/mcp", label: "MCP 凭据", description: "当前账号的工具访问凭据", icon: KeyRound },
] as const satisfies readonly SettingsDestination[];

function DestinationLink({ href, label, description, icon: Icon }: SettingsDestination) {
  return (
    <Link href={href} className="dashboard-settings-row dashboard-settings-row--link">
      <span className="dashboard-settings-row__icon">
        <Icon size={16} aria-hidden="true" />
      </span>
      <span className="dashboard-settings-row__body">
        <strong>{label}</strong>
        <small>{description}</small>
      </span>
      <ArrowRight size={16} aria-hidden="true" />
    </Link>
  );
}

export default async function SettingsOverviewPage() {
  const { session } = await requireWorkbenchIdentity("/settings");
  const [context, spaceFilters] = await Promise.all([
    getWorkbenchSettingsContext({ userId: session.context.userId }),
    getWorkbenchCompanyFilters({ userId: session.context.userId }),
  ]);
  const selectedSpace = getWorkbenchSelectedSpaceFilter({
    filters: spaceFilters,
    searchParamValue: undefined,
    cookieValue: undefined,
  });

  return (
    <WorkbenchShell
      activeKey="settings"
      title="设置"
      subtitle="管理当前个人账号、所属公司与平台级配置。"
      loginEmail={session.account?.email ?? session.loginEmail}
      spaceLabel={selectedSpace.label}
      selectedSpaceKey={selectedSpace.key}
      spaceFilters={spaceFilters}
      {...getWorkbenchShellLoginProps(session)}
    >
      <SettingsLayout activeKey="overview" context={context}>
        <>
          <SettingsSection title="个人设置" description={`当前账号：${context.user.email ?? context.user.name}`}>
            <div className="dashboard-settings-list">{PERSONAL_DESTINATIONS.map((item) => <DestinationLink key={item.href} {...item} />)}</div>
          </SettingsSection>

          <SettingsSection title="公司" description="公司是独立组织，角色决定可查看和管理的范围。">
            {context.companies.length > 0 ? (
              <div className="dashboard-settings-list">
                {context.companies.map((company) => (
                  <div key={company.id} className="dashboard-settings-row">
                    <span className="dashboard-settings-row__icon"><Building2 size={16} /></span>
                    <span className="dashboard-settings-row__body">
                      <strong>{company.name}</strong>
                      <small>{company.role} · {company.canManage ? "可管理" : "只读"}</small>
                    </span>
                    <Link href={`/companies/${company.id}`} className="dashboard-secondary-button">{company.canManage ? "管理公司" : "查看公司"}</Link>
                  </div>
                ))}
              </div>
            ) : (
              <div className="text-sm text-[#5d6b83]">当前账号尚未加入公司。</div>
            )}
            <Link href="/settings/companies" className="dashboard-settings-link">查看公司列表</Link>
          </SettingsSection>

          {context.isSiteAdmin ? (
            <SettingsSection title="平台设置" description="仅站点管理员可访问全站配置。">
              <div className="dashboard-settings-row">
                <span className="dashboard-settings-row__icon"><ShieldCheck size={16} /></span>
                <span className="dashboard-settings-row__body"><strong>平台设置</strong><small>站点域名、文件存储与 Worker 镜像目录</small></span>
                <Link href="/settings/admin" className="dashboard-secondary-button">打开平台设置</Link>
              </div>
            </SettingsSection>
          ) : null}
        </>
      </SettingsLayout>
    </WorkbenchShell>
  );
}
