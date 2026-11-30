import { setCompanyAutomationStatus } from "@humanthread/db";
import { NextResponse } from "next/server";

import { getWorkbenchCompanySettingsDetails } from "@/lib/workbench/workbench-settings-context";
import { resolveWorkbenchApiActor } from "@/lib/workbench/workbench-api-session";

export const runtime = "nodejs";

export async function PATCH(request: Request, context: { params: Promise<{ companyId: string; automationId: string }> }) {
  try {
    const actor = await resolveWorkbenchApiActor(request);
    const { companyId, automationId } = await context.params;
    const details = await getWorkbenchCompanySettingsDetails({ userId: actor.userId, companyId });
    if (!details) return NextResponse.json({ ok: false, errorCode: "company_forbidden" }, { status: 403 });
    if (!details.context.membership.canManageIntegrations) return NextResponse.json({ ok: false, errorCode: "automation_write_forbidden" }, { status: 403 });
    const body = await request.json() as { action?: unknown };
    if (body.action !== "pause" && body.action !== "resume") return NextResponse.json({ ok: false, errorCode: "automation_action_invalid" }, { status: 400 });
    await setCompanyAutomationStatus({ companyId, automationId, status: body.action === "pause" ? "paused" : "active" });
    return NextResponse.json({ ok: true });
  } catch (error) {
    return NextResponse.json({ ok: false, errorCode: error && typeof error === "object" && "code" in error ? String(error.code) : "automation_update_failed" }, { status: 400 });
  }
}
