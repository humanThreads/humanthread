import { listWorkbenchMcpCredentials } from "../../../lib/workbench/workbench-settings";
import { getWorkbenchShellLoginProps } from "../../../lib/workbench/workbench-avatar";
import { requireWorkbenchSession } from "../../../lib/workbench/workbench-route-auth";
import { getWorkbenchCompanyFilters } from "../../../lib/workbench/workbench-companies";
import { getWorkbenchSettingsContext } from "../../../lib/workbench/workbench-settings-context";
import { getWorkbenchSelectedSpaceFilter } from "../../../lib/workbench/workbench-space-filters";
import { getWorkbenchSiteSettings } from "../../../lib/workbench/workbench-site-settings";
import { SettingsSection } from "../../components/settings-form";
import { SettingsLayout } from "../../components/settings-layout";
import { WorkbenchShell } from "../../components/workbench-shell";
import { McpCredentialForm } from "./mcp-credential-form";
import { McpCredentialList } from "./mcp-credential-list";

export const dynamic = "force-dynamic";
export const MCP_CONFIG_SNIPPET_LINES = [
  "[mcp_servers.humanthread]",
  'bearer_token_env_var = "HUMANTHREAD_MCP_TOKEN"',
] as const;

function buildMcpConfigSnippet(mcpUrl: string) {
  return [
    "[mcp_servers.humanthread]",
    `url = "${mcpUrl}"`,
    'bearer_token_env_var = "HUMANTHREAD_MCP_TOKEN"',
  ].join("\n");
}

export default async function McpSettingsPage() {
  const { session } = await requireWorkbenchSession("/settings/mcp");
  const [settingsContext, companyFilters, credentials, siteSettings] = await Promise.all([
    getWorkbenchSettingsContext({ userId: session.context.userId }),
    getWorkbenchCompanyFilters({ userId: session.context.userId }),
    listWorkbenchMcpCredentials({ userId: session.context.userId }),
    getWorkbenchSiteSettings(),
  ]);
  const selectedSpace = getWorkbenchSelectedSpaceFilter({
    filters: companyFilters,
    searchParamValue: undefined,
    cookieValue: undefined,
  });

  return (
    <WorkbenchShell
      activeKey="settings"
      title="设置"
      loginEmail={session.account?.email ?? session.loginEmail}
      spaceLabel={selectedSpace.label}
      selectedSpaceKey={selectedSpace.key}
      spaceFilters={companyFilters}
      {...getWorkbenchShellLoginProps(session)}
    >
      <SettingsLayout activeKey="mcp" context={settingsContext}>
        <>
          <SettingsSection title="当前配置" description="Codex 使用的 Streamable HTTP 配置。Token 不会写入配置，只通过环境变量提供。">
            <pre className="dashboard-settings-code"><code>{buildMcpConfigSnippet(siteSettings.mcpUrl)}</code></pre>
            <p className="dashboard-footnote">
              先设置 <code>HUMANTHREAD_MCP_TOKEN</code> 环境变量，再执行
              {" "}
              <code>codex mcp add humanthread --url {siteSettings.mcpUrl} --bearer-token-env-var HUMANTHREAD_MCP_TOKEN</code>
              。配置后重启 Codex 会话，并先调用 <code>list_spaces</code>、<code>list_projects</code> 验证权限范围。
            </p>
          </SettingsSection>
          <SettingsSection title="个人 MCP 凭据" description="每个凭据都归当前个人账号所有，撤销后立即失效。">
            <McpCredentialList credentials={credentials} />
          </SettingsSection>
          <SettingsSection title="创建凭据" description="完整 token 只会在创建成功后展示一次。">
            <McpCredentialForm />
          </SettingsSection>
        </>
      </SettingsLayout>
    </WorkbenchShell>
  );
}
