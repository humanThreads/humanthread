import { getWorkbenchShellLoginProps } from "../../lib/workbench/workbench-avatar";
import { redirect } from "next/navigation";
import { requireWorkbenchSession } from "../../lib/workbench/workbench-route-auth";
import { WorkbenchShell } from "../components/workbench-shell";
import { WorkbenchButton } from "../components/workbench-ui";
import { createOssClient, readOssDownloadConfig } from "../../lib/downloads/oss-client";
import { readReleaseCatalog, type ReleaseCatalog } from "../../lib/downloads/release-catalog";
import { DownloadCatalog } from "./download-catalog";
import { resolveClientDownloadRedirectFromEnv } from "../../lib/workbench/workbench-client-download";

export const dynamic = "force-dynamic";

const EMPTY_CATALOG: ReleaseCatalog = {
  schemaVersion: 1,
  publishedAt: null,
  artifacts: {},
};

/**
 * Private deployments do not run their own release catalog. The shell links
 * their download entries to the official site; this guard covers direct
 * navigation and bookmarks to `/downloads` as well.
 */
export function resolveDownloadsPageRedirect(
  env: Record<string, string | undefined>,
): string | null {
  return resolveClientDownloadRedirectFromEnv(env);
}

export default async function DownloadsPage() {
  const officialRedirect = resolveDownloadsPageRedirect(process.env);
  if (officialRedirect) redirect(officialRedirect);
  const { session } = await requireWorkbenchSession("/downloads");
  let catalog = EMPTY_CATALOG;
  let catalogError = false;
  try {
    catalog = await readReleaseCatalog(createOssClient(readOssDownloadConfig()));
  } catch (error) {
    catalogError = true;
    const code = error instanceof Error && error.name ? error.name : "release_catalog_failed";
    console.error("Release catalog page failed", { code });
  }

  return (
    <WorkbenchShell
      activeKey="agents"
      title="客户端下载"
      subtitle="桌面客户端、移动端与命令行工具，全部来自已验证的发行目录。"
      loginEmail={session.loginEmail}
      {...getWorkbenchShellLoginProps(session)}
      actions={<WorkbenchButton href="/">返回工作台</WorkbenchButton>}
    >
      <DownloadCatalog catalog={catalog} error={catalogError} />
    </WorkbenchShell>
  );
}
