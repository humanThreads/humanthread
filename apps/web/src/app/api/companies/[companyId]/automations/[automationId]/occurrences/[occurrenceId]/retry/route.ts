import { retryAutomationOccurrence } from "@humanthread/db";
import { NextResponse } from "next/server";

import { getWorkbenchCompanySettingsDetails } from "@/lib/workbench/workbench-settings-context";
import { resolveWorkbenchApiActor } from "@/lib/workbench/workbench-api-session";

export const runtime = "nodejs";

export async function POST(request: Request, context: { params: Promise<{ companyId: string; occurrenceId: string }> }) {
  try {
    const actor = await resolveWorkbenchApiActor(request);
    const { companyId, occurrenceId } = await context.params;
    const details = await getWorkbenchCompanySettingsDetails({ userId: actor.userId, companyId });
    if (!details) return NextResponse.json({ ok: false, errorCode: "company_forbidden" }, { status: 403 });
    if (!details.context.membership.canManageIntegrations) return NextResponse.json({ ok: false, errorCode: "automation_write_forbidden" }, { status: 403 });
    await retryAutomationOccurrence({ companyId, occurrenceId });
    return NextResponse.json({ ok: true });
  } catch (error) {
    return NextResponse.json({ ok: false, errorCode: error && typeof error === "object" && "code" in error ? String(error.code) : "automation_retry_failed" }, { status: 400 });
  }
}
