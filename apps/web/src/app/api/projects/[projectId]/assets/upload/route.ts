import { createHash } from "node:crypto";

import { createProjectAssetVersion } from "@humanthread/db";
import { NextResponse } from "next/server";

import { getStorageSettings } from "@/lib/storage/storage-settings";
import { createStorageDriver } from "@/lib/storage/unified-storage";
import { getProjectHubView } from "@/lib/workbench/workbench-projects";
import { resolveWorkbenchApiActor } from "@/lib/workbench/workbench-api-session";

export const runtime = "nodejs";

const MAX_BYTES = 100 * 1024 * 1024;
const KINDS = new Set(["text", "image", "video", "node", "demo"]);

export async function POST(request: Request, context: { params: Promise<{ projectId: string }> }) {
  try {
    const actor = await resolveWorkbenchApiActor(request);
    const { projectId } = await context.params;
    const view = await getProjectHubView({ projectId, userId: actor.userId });
    if (!view) return NextResponse.json({ ok: false, errorCode: "project_forbidden" }, { status: 403 });
    if (!view.project.capabilities.manageRoadmap) return NextResponse.json({ ok: false, errorCode: "asset_write_forbidden" }, { status: 403 });
    const form = await request.formData();
    const file = form.get("file");
    if (!(file instanceof File) || file.size === 0 || file.size > MAX_BYTES) {
      return NextResponse.json({ ok: false, errorCode: "asset_file_invalid" }, { status: 400 });
    }
    const kind = String(form.get("kind") ?? "");
    if (!KINDS.has(kind)) return NextResponse.json({ ok: false, errorCode: "asset_kind_invalid" }, { status: 400 });
    const version = String(form.get("version") ?? "1");
    const config = await getStorageSettings();
    if (!config) return NextResponse.json({ ok: false, errorCode: "asset_storage_not_configured" }, { status: 503 });
    const body = new Uint8Array(await file.arrayBuffer());
    const checksum = `sha256:${createHash("sha256").update(body).digest("hex")}`;
    const key = `projects/${projectId}/assets/${createHash("md5").update(`${file.name}\0${checksum}`).digest("hex")}/${version}/${file.name.replace(/[^\w.-]+/gu, "_")}`;
    await createStorageDriver(config).put({ key, contentType: file.type || "application/octet-stream", body });
    const asset = await createProjectAssetVersion({
      projectId,
      name: String(form.get("name") ?? file.name).slice(0, 191),
      kind: kind as "text" | "image" | "video" | "node" | "demo",
      tags: String(form.get("tags") ?? "").split(",").map((tag) => tag.trim()).filter(Boolean),
      version,
      objectKey: key,
      checksum,
      mimeType: file.type || "application/octet-stream",
      byteSize: file.size,
      scanStatus: "pending",
      createdBy: actor.userId,
    });
    return NextResponse.json({ ok: true, asset }, { status: 201 });
  } catch (error) {
    return NextResponse.json({ ok: false, errorCode: error && typeof error === "object" && "code" in error ? String(error.code) : "asset_upload_failed" }, { status: 400 });
  }
}
