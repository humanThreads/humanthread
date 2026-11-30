import { redirect } from "next/navigation";
import type { WorkbenchSearchParams } from "../../lib/workbench/workbench-space-filters";

export const dynamic = "force-dynamic";

/**
 * The reviewed information architecture keeps run history inside the Loop menu
 * as a tab with real forward/back paging. The legacy cursor list is gone, so
 * this route only forwards bookmarks and task deep links to that tab.
 */
export default async function LoopRunsPage({ searchParams }: { searchParams?: Promise<WorkbenchSearchParams> } = {}) {
  const raw = await searchParams;
  const params = new URLSearchParams({ tab: "runs" });
  const space = raw && typeof raw.space === "string" ? raw.space : undefined;
  if (space) params.set("space", space);
  redirect(`/loops?${params.toString()}`);
}
