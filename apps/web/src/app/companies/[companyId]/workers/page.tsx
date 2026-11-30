import { redirect } from "next/navigation";
import { requireWorkbenchSession } from "../../../../lib/workbench/workbench-route-auth";

export const dynamic = "force-dynamic";

export default async function CompanyWorkerSettingsPage({ params }: { params: Promise<{ companyId: string }> }) {
  const { companyId } = await params;
  await requireWorkbenchSession(`/companies/${companyId}/workers`);
  redirect(`/companies/${encodeURIComponent(companyId)}/gateways`);
}
