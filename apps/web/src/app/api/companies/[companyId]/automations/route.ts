import { createCompanyAutomation, listCompanyAutomations } from "@humanthread/db";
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
    return NextResponse.json({ ok: true, automations: await listCompanyAutomations({ companyId }) });
  } catch {
    return NextResponse.json({ ok: false, errorCode: "automation_read_failed" }, { status: 500 });
  }
}

export async function POST(request: Request, context: { params: Promise<{ companyId: string }> }) {
  try {
    const actor = await resolveWorkbenchApiActor(request);
    const { companyId } = await context.params;
    const details = await getWorkbenchCompanySettingsDetails({ userId: actor.userId, companyId });
    if (!details) return NextResponse.json({ ok: false, errorCode: "company_forbidden" }, { status: 403 });
    if (!details.context.membership.canManageIntegrations) return NextResponse.json({ ok: false, errorCode: "automation_write_forbidden" }, { status: 403 });
    const body = await request.json() as Record<string, unknown>;
    const result = await createCompanyAutomation({
      companyId,
      name: String(body.name ?? ""),
      workflowVersion: String(body.workflowVersion ?? ""),
      cron: String(body.cron ?? ""),
      timezone: String(body.timezone ?? ""),
      overlapPolicy: body.overlapPolicy === "queue" || body.overlapPolicy === "cancel-previous" ? body.overlapPolicy : "skip",
      misfirePolicy: body.misfirePolicy === "skip" || body.misfirePolicy === "catch-up" ? body.misfirePolicy : "run-once",
      concurrency: Number(body.concurrency ?? 1),
      budget: String(body.budget ?? ""),
      ownerUserId: actor.userId,
      projectIds: Array.isArray(body.projectIds) ? body.projectIds.filter((id): id is string => typeof id === "string") : [],
    });
    return NextResponse.json({ ok: true, result }, { status: 201 });
  } catch (error) {
    return NextResponse.json({ ok: false, errorCode: error && typeof error === "object" && "code" in error ? String(error.code) : "automation_write_failed" }, { status: 400 });
  }
}
