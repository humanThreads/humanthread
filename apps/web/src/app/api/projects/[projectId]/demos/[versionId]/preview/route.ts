import { getPrototypeVersionForWorker } from "@humanthread/db";
import { NextResponse } from "next/server";

import { createOssClient, readOssDownloadConfig } from "@/lib/downloads/oss-client";
import { getProjectHubView } from "@/lib/workbench/workbench-projects";
import { resolveWorkbenchApiActor } from "@/lib/workbench/workbench-api-session";

export const runtime = "nodejs";

export async function GET(request: Request, context: { params: Promise<{ projectId: string; versionId: string }> }) {
  try {
    const actor = await resolveWorkbenchApiActor(request);
    const { projectId, versionId } = await context.params;
    const view = await getProjectHubView({ projectId, userId: actor.userId });
    if (!view) return NextResponse.json({ ok: false, errorCode: "project_forbidden" }, { status: 403 });
    const version = await getPrototypeVersionForWorker({ projectId, assetId: new URL(request.url).searchParams.get("assetId") ?? "", versionId });
    if (!version.entryPath.toLowerCase().endsWith(".html")) return NextResponse.json({ ok: false, errorCode: "demo_preview_entry_invalid" }, { status: 400 });
    const client = createOssClient(readOssDownloadConfig());
    const url = client.signatureUrl(version.objectKey, {
      expires: 60,
      method: "GET",
      response: { "cache-control": "no-store" },
    });
    return NextResponse.redirect(url, {
      status: 302,
      headers: { "cache-control": "no-store", "referrer-policy": "no-referrer" },
    });
  } catch (error) {
    const code = error && typeof error === "object" && "code" in error ? String(error.code) : "demo_preview_unavailable";
    return NextResponse.json({ ok: false, errorCode: code }, { status: code === "demo_preview_unconfigured" ? 503 : 400 });
  }
}
