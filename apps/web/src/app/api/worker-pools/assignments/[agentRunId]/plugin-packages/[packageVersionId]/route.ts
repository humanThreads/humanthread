import { createHash } from "node:crypto";

import { z } from "zod";
import { authenticateWorkerPoolSession, readLinuxWorkerPluginPackage } from "@humanthread/db";

import { getStorageSettings } from "@/lib/storage/storage-settings";
import { createStorageDriver } from "@/lib/storage/unified-storage";

export const runtime = "nodejs";

const agentRunIdSchema = z.string().trim().min(1).max(128);
const packageVersionIdSchema = z.string().regex(/^[a-f0-9]{32}$/u);
const querySchema = z.object({ poolId: z.string().regex(/^[a-f0-9]{32}$/u) }).strict();

export async function GET(
  request: Request,
  context: { params: Promise<{ agentRunId: string; packageVersionId: string }> },
): Promise<Response> {
  try {
    const sessionToken = request.headers.get("x-worker-pool-session")?.trim();
    if (!sessionToken) return errorResponse(401, "worker_pool_unauthorized", "Worker pool session is required");
    const [{ agentRunId, packageVersionId }, query] = await Promise.all([
      context.params,
      Promise.resolve(querySchema.parse({ poolId: new URL(request.url).searchParams.get("poolId") ?? undefined })),
    ]);
    const now = new Date();
    let session: Awaited<ReturnType<typeof authenticateWorkerPoolSession>>;
    let facts: Awaited<ReturnType<typeof readLinuxWorkerPluginPackage>>;
    try {
      session = await authenticateWorkerPoolSession({
        poolId: query.poolId,
        sessionToken,
        now,
      });
      facts = await readLinuxWorkerPluginPackage({
        agentRunId: agentRunIdSchema.parse(agentRunId),
        sessionId: session.sessionId,
        packageVersionId: packageVersionIdSchema.parse(packageVersionId),
        now,
      });
    } catch (error) {
      const knownCode = error && typeof error === "object" && "code" in error && typeof error.code === "string"
        ? error.code
        : null;
      if (knownCode === "worker_pool_unauthorized" || error instanceof z.ZodError) throw error;
      return errorResponse(503, "plugin_control_plane_unavailable", "Plugin package assignment control plane is temporarily unavailable");
    }
    if (!facts) return errorResponse(409, "stale_lease", "Plugin package is not frozen for the active assignment");
    if (facts.scanStatus !== "passed") {
      return errorResponse(409, "plugin_scan_pending", "Plugin package scan has not passed");
    }
    const storageConfig = await getStorageSettings();
    if (!storageConfig) return errorResponse(503, "plugin_storage_not_configured", "Plugin package storage is not configured");
    if (storageConfig.provider !== facts.provider) {
      return errorResponse(409, "plugin_archive_mismatch", "Plugin package storage provider no longer matches");
    }
    let object: Awaited<ReturnType<ReturnType<typeof createStorageDriver>["get"]>>;
    try {
      object = await createStorageDriver(storageConfig).get(facts.objectKey);
    } catch {
      return errorResponse(503, "plugin_storage_unavailable", "Plugin package storage is temporarily unavailable");
    }
    if (object.key !== facts.objectKey) {
      return errorResponse(409, "plugin_archive_mismatch", "Plugin storage returned a different object key");
    }
    const body = new Uint8Array(object.body);
    const sha256 = createHash("sha256").update(body).digest("hex");
    if (body.byteLength !== facts.sizeBytes || sha256 !== facts.archiveSha256) {
      return errorResponse(409, "plugin_archive_mismatch", "Plugin package archive does not match its frozen digest");
    }
    return new Response(body, {
      status: 200,
      headers: {
        "content-type": "application/vnd.humanthread.plugin+zip",
        "content-length": String(body.byteLength),
        "cache-control": "private, no-store",
        "x-plugin-archive-sha256": sha256,
      },
    });
  } catch (error) {
    const code = error && typeof error === "object" && "code" in error && typeof error.code === "string"
      ? error.code
      : error instanceof z.ZodError ? "validation_failed" : "validation_failed";
    return errorResponse(
      code === "worker_pool_unauthorized" ? 401
        : code === "stale_lease" ? 409
          : code === "plugin_storage_not_configured" || code === "plugin_control_plane_unavailable" ? 503
            : 400,
      code,
      error instanceof Error ? error.message : "Worker plugin package download failed",
    );
  }
}

function errorResponse(status: number, errorCode: string, message: string): Response {
  return Response.json({ ok: false, errorCode, message }, { status });
}
