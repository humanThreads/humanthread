import { createProjectAssetVersion, listProjectAssets, listProjectDemos } from "@humanthread/db";
import { NextResponse } from "next/server";

import { getProjectHubView } from "@/lib/workbench/workbench-projects";
import { resolveWorkbenchApiActor } from "@/lib/workbench/workbench-api-session";

export const runtime = "nodejs";

export async function GET(_request: Request, context: { params: Promise<{ projectId: string }> }) {
  try {
    const actor = await resolveWorkbenchApiActor(_request);
    const { projectId } = await context.params;
    const view = await getProjectHubView({ projectId, userId: actor.userId });
    if (!view) return NextResponse.json({ ok: false, errorCode: "project_forbidden" }, { status: 403 });
    const [assets, demos] = await Promise.all([listProjectAssets({ projectId }), listProjectDemos({ projectId })]);
    return NextResponse.json({ ok: true, backend: "connected", assets, demos });
  } catch (error) {
    const code = error && typeof error === "object" && "code" in error ? String(error.code) : "asset_read_failed";
    return NextResponse.json({ ok: false, errorCode: code }, { status: 500 });
  }
}

export async function POST(request: Request, context: { params: Promise<{ projectId: string }> }) {
  try {
    const actor = await resolveWorkbenchApiActor(request);
    const { projectId } = await context.params;
    const view = await getProjectHubView({ projectId, userId: actor.userId });
    if (!view) return NextResponse.json({ ok: false, errorCode: "project_forbidden" }, { status: 403 });
    if (!view.project.capabilities.manageRoadmap) return NextResponse.json({ ok: false, errorCode: "asset_write_forbidden" }, { status: 403 });
    const body = await request.json() as Record<string, unknown>;
    const kind = typeof body.kind === "string" && ["text", "image", "video", "node", "demo"].includes(body.kind) ? body.kind as "text" | "image" | "video" | "node" | "demo" : null;
    if (!kind) return NextResponse.json({ ok: false, errorCode: "asset_kind_invalid" }, { status: 400 });
    const asset = await createProjectAssetVersion({
      projectId,
      name: String(body.name ?? ""),
      kind,
      tags: Array.isArray(body.tags) ? body.tags.filter((tag): tag is string => typeof tag === "string") : [],
      version: String(body.version ?? ""),
      objectKey: String(body.objectKey ?? ""),
      checksum: String(body.checksum ?? ""),
      mimeType: String(body.mimeType ?? ""),
      byteSize: Number(body.byteSize),
      createdBy: actor.userId,
    });
    return NextResponse.json({ ok: true, asset }, { status: 201 });
  } catch (error) {
    return NextResponse.json({ ok: false, errorCode: error && typeof error === "object" && "code" in error ? String(error.code) : "asset_write_failed" }, { status: 400 });
  }
}
