import { prisma } from "./prisma";

export interface ProjectDemoDto {
  id: string;
  name: string;
  versions: Array<{
    id: string;
    version: string;
    entryPath: string;
    checksum: string;
    previewUrl: string | null;
    workerCheck: {
      expectedVersion: string;
      actualVersion: string;
      checksumMatch: boolean;
      status: "passed" | "mismatch" | "missing";
      evidence: string[];
    } | null;
  }>;
}

interface DemoDb {
  projectPrototypeAsset: { findMany(args: unknown): Promise<Array<Record<string, any>>> };
  projectPrototypeVersion: { findFirst(args: unknown): Promise<Record<string, any> | null> };
}

export async function listProjectDemos(input: { projectId: string; db?: DemoDb }): Promise<ProjectDemoDto[]> {
  const db = (input.db ?? prisma) as unknown as DemoDb;
  const rows = await db.projectPrototypeAsset.findMany({
    where: { projectId: input.projectId },
    orderBy: [{ updatedAt: "desc" }, { id: "asc" }],
    include: { versions: { orderBy: [{ createdAt: "desc" }, { id: "asc" }] } },
  });
  return rows.map((row) => ({
    id: String(row.id),
    name: String(row.name),
    versions: (row.versions ?? []).map((version: Record<string, any>) => ({
      id: String(version.id),
      version: String(version.version),
      entryPath: String(version.entryPath),
      checksum: String(version.checksum),
      previewUrl: null,
      workerCheck: normalizeWorkerCheck(version.workerCheck),
    })),
  }));
}

/** Worker 只接受固定 versionId，不允许 latest 或跨项目读取。 */
export async function getPrototypeVersionForWorker(input: {
  projectId: string;
  assetId: string;
  versionId: string;
  db?: DemoDb;
}): Promise<{ assetId: string; versionId: string; version: string; entryPath: string; objectKey: string; checksum: string; byteSize: number }> {
  if (!/^[a-f0-9]{32}$/u.test(input.assetId) || !/^[a-f0-9]{32}$/u.test(input.versionId)) {
    throw Object.assign(new Error("固定资产版本不存在"), { code: "prototype_version_invalid" });
  }
  const db = (input.db ?? prisma) as unknown as DemoDb;
  const row = await db.projectPrototypeVersion.findFirst({
    where: { id: input.versionId, assetId: input.assetId, asset: { projectId: input.projectId } },
  });
  if (!row) throw Object.assign(new Error("固定资产版本不存在"), { code: "prototype_version_not_found" });
  return {
    assetId: String(row.assetId),
    versionId: String(row.id),
    version: String(row.version),
    entryPath: String(row.entryPath),
    objectKey: String(row.objectKey),
    checksum: String(row.checksum),
    byteSize: Number(row.byteSize ?? 0),
  };
}

function normalizeWorkerCheck(value: unknown): ProjectDemoDto["versions"][number]["workerCheck"] {
  if (!value || typeof value !== "object") return null;
  const input = value as Record<string, unknown>;
  const status = input.status === "passed" || input.status === "mismatch" || input.status === "missing" ? input.status : "missing";
  return {
    expectedVersion: String(input.expectedVersion ?? ""),
    actualVersion: String(input.actualVersion ?? ""),
    checksumMatch: input.checksumMatch === true,
    status,
    evidence: Array.isArray(input.evidence) ? input.evidence.filter((item): item is string => typeof item === "string") : [],
  };
}
