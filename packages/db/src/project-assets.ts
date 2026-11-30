import { createHash } from "node:crypto";

import { prisma } from "./prisma";

/** 项目资产最小读模型：只返回脱敏 DTO，不暴露 objectKey 或存储凭证。 */
export interface ProjectAssetDto {
  id: string;
  name: string;
  kind: "text" | "image" | "video" | "node" | "demo";
  tags: string[];
  storageStatus: "online" | "offline";
  referenceCount: number;
  versions: Array<{
    id: string;
    version: string;
    checksum: string;
    mimeType: string;
    byteSize: number;
    scanStatus: "pending" | "passed" | "failed";
    createdAt: string;
  }>;
}

interface AssetReadDb {
  projectAsset: {
    findMany(args: unknown): Promise<Array<Record<string, any>>>;
  };
}

const KINDS = new Set(["text", "image", "video", "node", "demo"]);
const SCAN = new Set(["pending", "passed", "failed"]);

export async function listProjectAssets(input: {
  projectId: string;
  db?: AssetReadDb;
}): Promise<ProjectAssetDto[]> {
  const db = (input.db ?? prisma) as unknown as AssetReadDb;
  const rows = await db.projectAsset.findMany({
    where: { projectId: input.projectId },
    orderBy: [{ updatedAt: "desc" }, { id: "asc" }],
    include: {
      versions: { orderBy: [{ createdAt: "desc" }, { id: "asc" }] },
      _count: { select: { references: true } },
    },
  });
  return rows.map((row) => {
    const kind = KINDS.has(String(row.kind)) ? String(row.kind) as ProjectAssetDto["kind"] : "text";
    const tags = Array.isArray(row.tags) ? row.tags.filter((tag: unknown): tag is string => typeof tag === "string") : [];
    return {
      id: String(row.id),
      name: String(row.name),
      kind,
      tags,
      storageStatus: row.storageStatus === "offline" ? "offline" : "online",
      referenceCount: Number(row._count?.references ?? 0),
      versions: (row.versions ?? []).map((version: Record<string, any>) => ({
        id: String(version.id),
        version: String(version.version),
        checksum: String(version.checksum),
        mimeType: String(version.mimeType),
        byteSize: Number(version.byteSize ?? 0),
        scanStatus: SCAN.has(String(version.scanStatus)) ? String(version.scanStatus) as ProjectAssetDto["versions"][number]["scanStatus"] : "pending",
        createdAt: new Date(version.createdAt).toISOString(),
      })),
    };
  });
}

export async function createProjectAssetVersion(input: {
  projectId: string;
  assetId?: string;
  name: string;
  kind: "text" | "image" | "video" | "node" | "demo";
  tags?: string[];
  version: string;
  objectKey: string;
  checksum: string;
  mimeType: string;
  byteSize: number;
  scanStatus?: "pending" | "passed" | "failed";
  createdBy: string;
  db?: {
    projectAsset: { create(args: unknown): Promise<Record<string, any>>; findFirst(args: unknown): Promise<Record<string, any> | null> };
    projectAssetVersion: { create(args: unknown): Promise<Record<string, any>> };
  };
}): Promise<ProjectAssetDto> {
  if (!/^sha256:[a-f0-9]{64}$/u.test(input.checksum)) throw Object.assign(new Error("摘要必须是 sha256"), { code: "asset_checksum_invalid" });
  if (!Number.isSafeInteger(input.byteSize) || input.byteSize < 0) throw Object.assign(new Error("文件大小不合法"), { code: "asset_size_invalid" });
  if (!input.objectKey.trim() || !input.objectKey.includes("://")) throw Object.assign(new Error("对象键不合法"), { code: "asset_object_key_invalid" });
  if (!input.version.trim() || input.version === "latest") throw Object.assign(new Error("版本必须固定，不能使用 latest"), { code: "asset_version_invalid" });
  const db = (input.db ?? prisma) as unknown as NonNullable<Parameters<typeof createProjectAssetVersion>[0]["db"]>;
  const id = input.assetId ?? createHash("md5").update(`asset\0${input.projectId}\0${input.name}\0${Date.now()}`).digest("hex");
  const asset = input.assetId
    ? await db.projectAsset.findFirst({ where: { id: input.assetId, projectId: input.projectId } })
    : await db.projectAsset.create({ data: { id, projectId: input.projectId, name: input.name, kind: input.kind, tags: input.tags ?? [], createdBy: input.createdBy } });
  if (!asset) throw Object.assign(new Error("资产不存在"), { code: "asset_not_found" });
  await db.projectAssetVersion.create({
    data: {
      id: createHash("md5").update(`asset-version\0${asset.id}\0${input.version}`).digest("hex"),
      assetId: asset.id, version: input.version, objectKey: input.objectKey, checksum: input.checksum,
      mimeType: input.mimeType, byteSize: BigInt(input.byteSize), scanStatus: input.scanStatus ?? "pending",
    },
  });
  return {
    id: String(asset.id), name: String(asset.name), kind: input.kind, tags: input.tags ?? [],
    storageStatus: "online", referenceCount: 0,
    versions: [{
      id: createHash("md5").update(`asset-version\0${asset.id}\0${input.version}`).digest("hex"), version: input.version,
      checksum: input.checksum, mimeType: input.mimeType, byteSize: input.byteSize, scanStatus: input.scanStatus ?? "pending",
      createdAt: new Date().toISOString(),
    }],
  };
}
