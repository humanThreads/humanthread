import { redirect } from "next/navigation";
import { requireWorkbenchSession } from "../../../lib/workbench/workbench-route-auth";

export const dynamic = "force-dynamic";

export default async function WorkerSettingsPage() {
  await requireWorkbenchSession("/settings/workers");
  redirect("/settings/companies");
}
