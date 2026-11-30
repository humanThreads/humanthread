import { redirect } from "next/navigation";

import { requireWorkbenchSession } from "../../../../lib/workbench/workbench-route-auth";

export const dynamic = "force-dynamic";

export default async function CompanyToPluginsRedirect({ params }: { params: Promise<{ companyId: string }> }) {
  const { companyId } = await params;
  await requireWorkbenchSession(`/companies/${companyId}`);
  redirect(`/plugins?space=${encodeURIComponent(companyId)}&tab=automation`);
}
