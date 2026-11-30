import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, open, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  inspectPluginPackageArchive,
  registerPluginPackageArchive,
} from "@humanthread/db";
import { z } from "zod";

import {
  pluginCommandFailure,
  pluginCommandSuccess,
  resolvePluginCompanyRole,
} from "@/lib/plugins/plugin-installation-http";
import { getStorageSettings } from "@/lib/storage/storage-settings";
import { createStorageDriver } from "@/lib/storage/unified-storage";
import { resolveWorkbenchApiActor } from "@/lib/workbench/workbench-api-session";

const MAX_ARCHIVE_BYTES = 256 * 1024 * 1024;
const querySchema = z.object({ companyId: z.string().trim().min(1).max(64) }).strict();

export async function POST(request: Request): Promise<Response> {
  let temporaryDirectory: string | undefined;
  try {
    const actor = await resolveWorkbenchApiActor(request);
    const companyId = querySchema.parse({ companyId: new URL(request.url).searchParams.get("companyId") ?? undefined }).companyId;
    const role = await resolvePluginCompanyRole({ userId: actor.userId, companyId });
    if (role !== "owner" && role !== "admin") {
      throw Object.assign(new Error("Company plugin management is required"), { code: "plugin_installation_unauthorized" });
    }
    const signature = request.headers.get("x-plugin-signature");
    if (!signature || signature.length > 4096) {
      throw Object.assign(new Error("Plugin package signature is required"), { code: "plugin_validation_failed" });
    }
    const declaredLength = Number(request.headers.get("content-length") ?? "0");
    if (!Number.isFinite(declaredLength) || declaredLength > MAX_ARCHIVE_BYTES) {
      throw Object.assign(new Error("Plugin package exceeds the archive size limit"), { code: "plugin_validation_failed" });
    }
    temporaryDirectory = await mkdtemp(join(tmpdir(), "humanthread-plugin-upload-"));
    const archivePath = join(temporaryDirectory, `${randomUUID()}.htplugin`);
    const archive = await open(archivePath, "wx", 0o600);
    let receivedBytes = 0;
    try {
      const reader = request.body?.getReader();
      if (reader) {
        try {
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            const bytes = Buffer.from(value);
            receivedBytes += bytes.byteLength;
            if (receivedBytes > MAX_ARCHIVE_BYTES) {
              await reader.cancel();
              throw Object.assign(new Error("Plugin package exceeds the archive size limit"), { code: "plugin_validation_failed" });
            }
            await archive.write(bytes);
          }
        } finally {
          reader.releaseLock();
        }
      }
    } finally {
      await archive.close();
    }
    if (receivedBytes === 0) {
      throw Object.assign(new Error("Plugin package is empty"), { code: "plugin_validation_failed" });
    }
    const inspected = await inspectPluginPackageArchive({
      companyId,
      actorUserId: actor.userId,
      actorRole: role,
      archivePath,
    });
    const storageConfig = await getStorageSettings();
    if (!storageConfig) {
      throw Object.assign(new Error("Plugin package storage is not configured"), { code: "plugin_storage_not_configured" });
    }
    const storage = createStorageDriver(storageConfig);
    let objectKey = `plugin-packages/${inspected.packageVersionId}.htplugin`;
    const archiveBytes = new Uint8Array(await readFile(archivePath));
    const archiveSha256 = createHash("sha256").update(archiveBytes).digest("hex");
    const inspectedDigest = inspected.archive.sha256.startsWith("sha256:")
      ? inspected.archive.sha256.slice(7)
      : inspected.archive.sha256;
    if (archiveBytes.byteLength !== inspected.archive.byteSize || archiveSha256 !== inspectedDigest) {
      throw Object.assign(new Error("Plugin package changed after inspection"), { code: "plugin_archive_mismatch" });
    }
    const put = await storage.put({
      key: objectKey,
      contentType: "application/vnd.humanthread.plugin+zip",
      body: archiveBytes,
    });
    objectKey = put.key;
    let stored = false;
    try {
      const result = await registerPluginPackageArchive({
        companyId,
        actorUserId: actor.userId,
        actorRole: role,
        packageVersionId: inspected.packageVersionId,
        archivePath,
        signature,
        now: new Date(),
        archive: {
          objectKey: put.key,
          byteSize: archiveBytes.byteLength,
          sha256: archiveSha256,
          provider: put.provider,
          scanStatus: put.scanStatus,
        },
      });
      stored = true;
      return pluginCommandSuccess(result, result.replayed ? 200 : 201);
    } finally {
      if (!stored) await storage.delete(objectKey);
    }
  } catch (error) {
    return pluginCommandFailure(error);
  } finally {
    if (temporaryDirectory) await rm(temporaryDirectory, { recursive: true, force: true });
  }
}
