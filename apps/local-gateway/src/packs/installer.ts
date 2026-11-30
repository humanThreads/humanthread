import { createHash } from "node:crypto";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { dirname, join, normalize, sep } from "node:path";

import JSZip, { type JSZipObject } from "jszip";

import type { GatewayDatabase } from "../persistence/sqlite";
import { sendGatewaySignedRequest } from "../platform/signed-request";
import { parseManifestV2, type PackKind } from "./manifest";
import { verifyPackSignature } from "./verify";

const MAX_ARCHIVE_BYTES = 64 * 1024 * 1024;
const KIND_DIRECTORIES: Readonly<Record<PackKind, string>> = {
  agent: "agents",
  env: "envs",
  plugin: "plugins",
};

export interface InstallPackInput {
  readonly database: GatewayDatabase;
  readonly gatewayId: string;
  readonly privateKey: import("node:crypto").KeyObject;
  readonly apiBaseUrl: string;
  readonly companyId: string;
  readonly packageVersionId: string;
  readonly packsRoot: string;
  readonly fetch?: typeof fetch;
  readonly sendSigned?: (body: string) => Promise<Response>;
  readonly now?: Date;
}

export interface InstalledPackResult {
  readonly kind: PackKind;
  readonly name: string;
  readonly version: string;
  readonly installedPath: string;
  readonly digest: string;
}

/**
 * 从平台按设备签名请求下载已登记插件包，二次校验归档摘要与 manifest 签名，
 * 再安全解压到共享 PVC 的 `<packsRoot>/<agents|envs|plugins>/<name>/<version>`。
 */
export async function installPackFromPlatform(input: InstallPackInput): Promise<InstalledPackResult> {
  const body = JSON.stringify({ companyId: input.companyId, packageVersionId: input.packageVersionId });
  const response = input.sendSigned
    ? await input.sendSigned(body)
    : await sendGatewaySignedRequest({
      database: input.database,
      gatewayId: input.gatewayId,
      privateKey: input.privateKey,
      url: new URL("/api/gateway/packs", input.apiBaseUrl),
      method: "POST",
      body,
      ...(input.fetch ? { fetch: input.fetch } : {}),
    });
  const payload = await response.json().catch(() => null) as {
    ok?: boolean;
    result?: {
      manifest?: unknown;
      digest?: string;
      archiveSha256?: string;
      archiveBase64?: string;
      trustRoot?: { keyId: string; publicKey: string; notBefore: string; notAfter: string; revokedAt: string | null };
    };
  } | null;
  const result = payload?.ok === true ? payload.result : null;
  if (!response.ok || !result?.archiveBase64 || !result.manifest || !result.trustRoot) {
    throw new Error(`pack_install_download_failed_${response.status}`);
  }
  const archive = Buffer.from(result.archiveBase64, "base64");
  if (archive.byteLength === 0 || archive.byteLength > MAX_ARCHIVE_BYTES) {
    throw new Error("pack_install_archive_size_invalid");
  }
  const archiveSha256 = createHash("sha256").update(archive).digest("hex");
  if (archiveSha256 !== result.archiveSha256) {
    throw new Error("pack_install_archive_digest_mismatch");
  }
  const manifest = parseManifestV2(result.manifest);
  if (result.digest !== manifest.digest) {
    throw new Error("pack_install_manifest_digest_mismatch");
  }
  verifyPackSignature({
    manifest,
    trustRoots: [{
      keyId: result.trustRoot.keyId,
      publicKey: result.trustRoot.publicKey,
      notBefore: result.trustRoot.notBefore,
      notAfter: result.trustRoot.notAfter,
      revokedAt: result.trustRoot.revokedAt,
    }],
    now: input.now ?? new Date(),
  });
  const target = join(input.packsRoot, KIND_DIRECTORIES[manifest.kind], manifest.name, manifest.version);
  await rm(target, { recursive: true, force: true });
  await mkdir(target, { recursive: true });
  const zip = await JSZip.loadAsync(archive);
  for (const [entryName, entry] of Object.entries(zip.files) as [string, JSZipObject][]) {
    if (entry.dir) continue;
    const relative = normalize(entryName).split(sep).join("/");
    if (relative.startsWith("/") || relative.split("/").includes("..")) {
      throw new Error("pack_install_entry_path_invalid");
    }
    const destination = join(target, relative);
    if (!destination.startsWith(`${target}${sep}`) && destination !== target) {
      throw new Error("pack_install_entry_path_invalid");
    }
    await mkdir(dirname(destination), { recursive: true });
    await writeFile(destination, await entry.async("nodebuffer"));
  }
  // 运行时扫描约定：目标目录根部必须有 manifest.json。
  await writeFile(join(target, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`);
  return { kind: manifest.kind, name: manifest.name, version: manifest.version, installedPath: target, digest: manifest.digest };
}
