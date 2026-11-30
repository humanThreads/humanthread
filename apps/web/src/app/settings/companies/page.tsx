import { Building2, UsersRound } from "lucide-react";
import Link from "next/link";
import { getWorkbenchShellLoginProps } from "../../../lib/workbench/workbench-avatar";
import { getWorkbenchCompanyFilters } from "../../../lib/workbench/workbench-companies";
import { requireWorkbenchSession } from "../../../lib/workbench/workbench-route-auth";
import { getWorkbenchSettingsContext } from "../../../lib/workbench/workbench-settings-context";
import { getWorkbenchSelectedSpaceFilter } from "../../../lib/workbench/workbench-space-filters";
import { SettingsSection } from "../../components/settings-form";
import { SettingsLayout } from "../../components/settings-layout";
import { WorkbenchShell } from "../../components/workbench-shell";
import { EmptyState } from "../../components/workbench-ui";
import { CompanyCreateDialog } from "./company-create-dialog";

export const dynamic = "force-dynamic";

interface CompanySettingsPageProps {
  searchParams?: Promise<Record<string, string | string[] | undefined>>;
}

const EMPTY_SEARCH_PARAMS: Record<string, string | string[] | undefined> = {};

function firstParam(value: string | string[] | undefined) {
  return Array.isArray(value) ? value[0] : value;
}

export default async function CompanySettingsPage({
  searchParams,
}: CompanySettingsPageProps = {}) {
  const { session } = await requireWorkbenchSession("/settings/companies");
  const [settingsContext, companyFilters, resolvedSearchParams] = await Promise.all([
    getWorkbenchSettingsContext({ userId: session.context.userId }),
    getWorkbenchCompanyFilters({ userId: session.context.userId }),
    searchParams ?? Promise.resolve(EMPTY_SEARCH_PARAMS),
  ]);
  const selectedSpace = getWorkbenchSelectedSpaceFilter({
    filters: companyFilters,
    searchParamValue: undefined,
    cookieValue: undefined,
  });
  const choosingMembers = firstParam(resolvedSearchParams.intent) === "members";

  return (
    <WorkbenchShell
      activeKey="settings"
      title={choosingMembers ? "选择公司" : "公司管理"}
      subtitle={choosingMembers
        ? "选择要查看成员与角色的公司，不会自动使用第一家公司。"
        : "查看当前账号加入的公司、角色和可管理范围。"}
      loginEmail={session.account?.email ?? session.loginEmail}
      spaceLabel={selectedSpace.label}
      selectedSpaceKey={selectedSpace.key}
      spaceFilters={companyFilters}
      {...getWorkbenchShellLoginProps(session)}
    >
      <SettingsLayout activeKey="companies" context={settingsContext}>
        <>
          <SettingsSection
            title={choosingMembers ? "所属公司" : "公司目录"}
            description={choosingMembers
              ? "公司成员关系是独立权限边界，请明确选择要进入的公司。"
              : "公司与个人账号相互独立。每一行都显示当前账号在该公司的角色与可执行范围。"}
            action={choosingMembers ? undefined : <CompanyCreateDialog />}
          >
            {settingsContext.companies.length > 0 ? (
              <div className="dashboard-settings-list">
                {settingsContext.companies.map((company) => {
                  const target = choosingMembers
                    ? `/companies/${company.id}/members`
                    : `/companies/${company.id}`;

                  return (
                    <div key={company.id} className="dashboard-settings-row">
                      <span className="dashboard-settings-row__icon"><Building2 size={16} aria-hidden="true" /></span>
                      <span className="dashboard-settings-row__body">
                        <strong>{company.name}</strong>
                        <small>当前角色：{company.role} · {company.canManage ? "可管理资料与成员" : "可查看公司关系"}</small>
                      </span>
                      <span className="dashboard-settings-row__actions">
                        <span className="dashboard-status dashboard-status--positive">成员关系有效</span>
                        <Link href={target} className="dashboard-secondary-button">
                          {choosingMembers ? "查看成员" : company.canManage ? "管理公司" : "查看公司"}
                        </Link>
                      </span>
                    </div>
                  );
                })}
              </div>
            ) : (
              <EmptyState
                title="暂无公司关系"
                description={choosingMembers
                  ? "当前账号尚未加入任何公司，无法进入公司成员页。"
                  : "当前账号尚未加入任何公司，可以创建公司并成为 owner。"}
              />
            )}
          </SettingsSection>
          {!choosingMembers && settingsContext.companies.length > 0 ? (
            <SettingsSection title="成员与角色" description="成员关系是独立权限边界，需要明确选择要进入的公司。">
              <div className="dashboard-settings-list">
                {settingsContext.companies.map((company) => (
                  <div key={company.id} className="dashboard-settings-row">
                    <span className="dashboard-settings-row__icon"><UsersRound size={16} aria-hidden="true" /></span>
                    <span className="dashboard-settings-row__body">
                      <strong>{company.name}</strong>
                      <small>{company.role} · {company.canManage ? "可管理" : "只读"}</small>
                    </span>
                    <Link href={`/companies/${company.id}/members`} className="dashboard-secondary-button">
                      <UsersRound size={14} aria-hidden="true" />查看成员
                    </Link>
                  </div>
                ))}
              </div>
            </SettingsSection>
          ) : null}
        </>
      </SettingsLayout>
    </WorkbenchShell>
  );
}
