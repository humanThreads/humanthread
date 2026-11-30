import { redirect } from "next/navigation";

import { requireWorkbenchSession } from "../../../../lib/workbench/workbench-route-auth";

export const dynamic = "force-dynamic";

/**
 * 旧的公司网关独立页。
 *
 * 入口已经收敛到 `/gateways` 聚合页，这里保留 URL 兼容：先把鉴权做完，再跳到
 * 聚合页的单公司视图。这样只有一套渲染实现，旧书签与外部链接仍然可用。
 */
export default async function CompanyGatewaySettingsPage({
  params,
}: {
  params: Promise<{ companyId: string }>;
}) {
  const { companyId } = await params;
  await requireWorkbenchSession(`/companies/${companyId}/gateways`);
  redirect(`/gateways?company=${encodeURIComponent(companyId)}`);
}
