import { authenticateWorkerPoolSession, getPrototypeVersionForWorker, prisma } from "@humanthread/db";
import { NextResponse } from "next/server";

import { prototypeChecksumMatches } from "@/lib/assets/prototype-integrity";
import { getStorageSettings } from "@/lib/storage/storage-settings";
import { createStorageDriver } from "@/lib/storage/unified-storage";

export const runtime = "nodejs";

const ID = /^[a-f0-9]{32}$/u;

export async function GET(request: Request, context: { params: Promise<{ agentRunId: string; versionId: string }> }) {
  try {
    const token = request.headers.get("x-worker-pool-session")?.trim();
    if (!token) return NextResponse.json({ ok: false, errorCode: "worker_pool_unauthorized" }, { status: 401 });
    const { agentRunId, versionId } = await context.params;
    const url = new URL(request.url);
    const poolId = url.searchParams.get("poolId") ?? "";
    const assetId = url.searchParams.get("assetId") ?? "";
    if (!ID.test(poolId) || !ID.test(versionId) || !ID.test(assetId)) {
      return NextResponse.json({ ok: false, errorCode: "validation_failed" }, { status: 400 });
    }
    const session = await authenticateWorkerPoolSession({ poolId, sessionToken: token, now: new Date() });
    const run = await prisma.agentRun.findFirst({
      where: { id: agentRunId, linuxWorkerPoolSessionId: session.sessionId },
      select: { projectId: true, status: true },
    });
    if (!run?.projectId) return NextResponse.json({ ok: false, errorCode: "assignment_not_found" }, { status: 403 });
    const version = await getPrototypeVersionForWorker({ projectId: run.projectId, assetId, versionId });
    const config = await getStorageSettings();
    if (!config) return NextResponse.json({ ok: false, errorCode: "asset_storage_not_configured" }, { status: 503 });
    const object = await createStorageDriver(config).get(version.objectKey);
    if (!prototypeChecksumMatches(object.body, version.checksum)) {
      return NextResponse.json({ ok: false, errorCode: "prototype_checksum_mismatch" }, { status: 409 });
    }
    return new Response(new Uint8Array(object.body), {
      status: 200,
      headers: {
        "content-type": object.contentType || "application/octet-stream",
        "content-length": String(object.body.byteLength),
        "cache-control": "private, no-store",
        "x-prototype-checksum": version.checksum,
      },
    });
  } catch (error) {
    const code = error && typeof error === "object" && "code" in error ? String(error.code) : "prototype_read_failed";
    return NextResponse.json({ ok: false, errorCode: code }, { status: code === "worker_pool_unauthorized" ? 401 : 400 });
  }
}
