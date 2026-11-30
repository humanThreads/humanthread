import { listMarketplacePlugins } from "@humanthread/db";
import { NextResponse } from "next/server";

import { getWorkbenchCompanySettingsDetails } from "@/lib/workbench/workbench-settings-context";
import { resolveWorkbenchApiActor } from "@/lib/workbench/workbench-api-session";

export const runtime = "nodejs";

export async function GET(_request: Request, context: { params: Promise<{ companyId: string }> }) {
  try {
    const actor = await resolveWorkbenchApiActor(_request);
    const { companyId } = await context.params;
    const details = await getWorkbenchCompanySettingsDetails({ userId: actor.userId, companyId });
    if (!details) return NextResponse.json({ ok: false, errorCode: "company_forbidden" }, { status: 403 });
    return NextResponse.json({ ok: true, plugins: await listMarketplacePlugins({ companyId }) });
  } catch {
    return NextResponse.json({ ok: false, errorCode: "marketplace_read_failed" }, { status: 500 });
  }
}
