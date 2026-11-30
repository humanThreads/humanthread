import { sendGatewaySignedRequest } from "../platform/signed-request";

export interface WorkerImageCatalogVersion {
  id: string;
  tag: string;
  digest: string;
  publishedAt: string | null;
}

export interface WorkerImageCatalogSource {
  id: string;
  ownerType: "platform" | "company";
  companyId: string | null;
  name: string;
  repository: string;
  versions: WorkerImageCatalogVersion[];
}

export interface SelectedWorkerImageVersion {
  versionId: string;
  sourceId: string;
  sourceName: string;
  versionTag: string;
  repository: string;
  digest: string;
  imageReference: string;
}

export function selectWorkerImageVersion(
  sources: readonly WorkerImageCatalogSource[],
  input: { companyId: string; versionId: string },
): SelectedWorkerImageVersion {
  if (!/^[a-f0-9]{32}$/u.test(input.versionId)) {
    throw catalogError("worker_image_version_not_available", "Worker image version is not available");
  }
  for (const source of sources) {
    if (source.ownerType === "company" && source.companyId !== input.companyId) continue;
    if (source.ownerType === "platform" && source.companyId !== null) continue;
    if (!/^[^\s@]+@sha256:[a-f0-9]{64}$/u.test(`${source.repository}@${"sha256:" + "0".repeat(64)}`)) {
      throw catalogError("worker_image_catalog_invalid", "Worker image repository is invalid");
    }
    const version = source.versions.find((candidate) => candidate.id === input.versionId);
    if (!version) continue;
    if (!/^sha256:[a-f0-9]{64}$/u.test(version.digest)) {
      throw catalogError("worker_image_catalog_invalid", "Worker image digest is invalid");
    }
    return {
      versionId: version.id,
      sourceId: source.id,
      sourceName: source.name,
      versionTag: version.tag,
      repository: source.repository,
      digest: version.digest,
      imageReference: `${source.repository}@${version.digest}`,
    };
  }
  throw catalogError("worker_image_version_not_available", "Worker image version is not available");
}

export async function fetchAvailableWorkerImageVersions(input: {
  platformUrl: string;
  companyId: string;
  database: import("../persistence/sqlite").GatewayDatabase;
  gatewayId: string;
  privateKey: import("node:crypto").KeyObject;
  fetch?: typeof fetch;
  now?: () => Date;
  nonce?: () => string;
  allowedPlatformUrl?: string;
}): Promise<WorkerImageCatalogSource[]> {
  const base = new URL(input.platformUrl);
  if (base.protocol !== "https:" && base.protocol !== "http:") {
    throw catalogError("worker_image_catalog_endpoint_invalid", "Worker image catalog endpoint is invalid");
  }
  if (input.allowedPlatformUrl) {
    const allowed = new URL(input.allowedPlatformUrl);
    if (allowed.origin !== base.origin) {
      throw catalogError("worker_image_catalog_endpoint_invalid", "Worker image catalog endpoint is invalid");
    }
  }
  const url = new URL(`${base.toString().replace(/\/$/u, "")}/api/gateway/worker-images`);
  url.searchParams.set("companyId", input.companyId);
  const response = await sendGatewaySignedRequest({
    database: input.database,
    url,
    method: "GET",
    body: "",
    gatewayId: input.gatewayId,
    privateKey: input.privateKey,
    ...(input.fetch ? { fetch: input.fetch } : {}),
    ...(input.now ? { now: input.now } : {}),
    ...(input.nonce ? { nonce: input.nonce } : {}),
  });
  const payload: unknown = await response.json().catch(() => null);
  if (!response.ok || !isCatalogResponse(payload)) {
    throw catalogError("worker_image_catalog_unavailable", "Worker image catalog is unavailable");
  }
  return payload.sources;
}

function isCatalogResponse(value: unknown): value is { ok: true; sources: WorkerImageCatalogSource[] } {
  if (!value || typeof value !== "object") return false;
  const record = value as Record<string, unknown>;
  return record.ok === true && Array.isArray(record.sources) && record.sources.every((source) => {
    if (!source || typeof source !== "object") return false;
    const entry = source as Record<string, unknown>;
    return typeof entry.id === "string"
      && (entry.ownerType === "platform" || entry.ownerType === "company")
      && (entry.companyId === null || typeof entry.companyId === "string")
      && typeof entry.name === "string"
      && typeof entry.repository === "string"
      && Array.isArray(entry.versions)
      && entry.versions.every((version) => version && typeof version === "object"
        && typeof (version as Record<string, unknown>).id === "string"
        && typeof (version as Record<string, unknown>).tag === "string"
        && typeof (version as Record<string, unknown>).digest === "string");
  });
}

function catalogError(code: string, message: string): Error & { code: string } {
  return Object.assign(new Error(message), { code });
}
