import { freezeRecoveryPolicy, getRecoveryState } from "@humanthread/db";
import { NextResponse } from "next/server";

import { getProjectHubView } from "@/lib/workbench/workbench-projects";
import { resolveWorkbenchApiActor } from "@/lib/workbench/workbench-api-session";

export const runtime = "nodejs";

export async function GET(_request: Request, context: { params: Promise<{ projectId: string }> }) {
  const actor = await resolveWorkbenchApiActor(_request);
  const { projectId } = await context.params;
  if (!await getProjectHubView({ projectId, userId: actor.userId })) return NextResponse.json({ ok: false, errorCode: "project_forbidden" }, { status: 403 });
  return NextResponse.json({ ok: true, state: await getRecoveryState({ projectId }) });
}

export async function POST(request: Request, context: { params: Promise<{ projectId: string }> }) {
  try {
    const actor = await resolveWorkbenchApiActor(request);
    const { projectId } = await context.params;
    const view = await getProjectHubView({ projectId, userId: actor.userId });
    if (!view) return NextResponse.json({ ok: false, errorCode: "project_forbidden" }, { status: 403 });
    if (!view.project.capabilities.manageRoadmap) return NextResponse.json({ ok: false, errorCode: "recovery_policy_forbidden" }, { status: 403 });
    const body = await request.json() as Record<string, unknown>;
    const state = await freezeRecoveryPolicy({
      projectId,
      levels: Array.isArray(body.levels) ? body.levels.filter((level): level is string => typeof level === "string") : [],
      allowedReworkRoutes: Array.isArray(body.allowedReworkRoutes) ? body.allowedReworkRoutes.filter((route): route is string => typeof route === "string") : [],
      fallbackCapabilities: [],
      maxAttempts: Number(body.maxAttempts),
      maxCost: typeof body.maxCost === "string" ? body.maxCost : "",
      maxDurationMinutes: Number(body.maxDurationMinutes),
      manualApprovalRequired: body.manualApprovalRequired !== false,
    });
    return NextResponse.json({ ok: true, state });
  } catch (error) {
    return NextResponse.json({ ok: false, errorCode: error && typeof error === "object" && "code" in error ? String(error.code) : "recovery_policy_save_failed" }, { status: 400 });
  }
}
