import { describe, expect, it } from "vitest";

import { createProjectAssetVersion, listProjectAssets } from "./project-assets";

function db(rows: Array<Record<string, unknown>>) {
  return { projectAsset: { findMany: async () => rows } };
}

describe("listProjectAssets", () => {
  it("returns only masked asset DTO fields", async () => {
    const result = await listProjectAssets({ projectId: "p1", db: db([{
      id: "a".repeat(32), name: "需求", kind: "text", tags: ["需求"], storageStatus: "online",
      objectKey: "secret/key", _count: { references: 2 },
      versions: [{ id: "v".repeat(32), version: "1", checksum: "sha256:x", mimeType: "text/plain", byteSize: 12n, scanStatus: "passed", createdAt: new Date("2026-11-07T00:00:00Z"), objectKey: "secret/key" }],
    }]) });
    expect(result[0]).toMatchObject({ name: "需求", referenceCount: 2, storageStatus: "online" });
    expect(result[0]!.versions[0]).not.toHaveProperty("objectKey");
    expect(result[0]).not.toHaveProperty("objectKey");
    expect(result[0]!.versions[0]!.byteSize).toBe(12);
  });

  it("fails closed for unknown scan status and offline storage", async () => {
    const result = await listProjectAssets({ projectId: "p1", db: db([{
      id: "a".repeat(32), name: "图", kind: "image", tags: [], storageStatus: "offline", _count: { references: 0 },
      versions: [{ id: "v".repeat(32), version: "1", checksum: "sha256:y", mimeType: "image/png", byteSize: 1, scanStatus: "unknown", createdAt: new Date() }],
    }]) });
    expect(result[0]!.storageStatus).toBe("offline");
    expect(result[0]!.versions[0]!.scanStatus).toBe("pending");
  });
});

describe("createProjectAssetVersion", () => {
  it("rejects latest, bad checksum and non-object keys", async () => {
    const db = { projectAsset: { create: async () => ({}), findFirst: async () => null }, projectAssetVersion: { create: async () => ({}) } };
    const base = { projectId: "p", name: "a", kind: "text" as const, version: "1", objectKey: "s3://bucket/key", checksum: `sha256:${"a".repeat(64)}`, mimeType: "text/plain", byteSize: 1, createdBy: "u", db };
    await expect(createProjectAssetVersion({ ...base, version: "latest" })).rejects.toMatchObject({ code: "asset_version_invalid" });
    await expect(createProjectAssetVersion({ ...base, checksum: "sha256:bad" })).rejects.toMatchObject({ code: "asset_checksum_invalid" });
    await expect(createProjectAssetVersion({ ...base, objectKey: "relative/key" })).rejects.toMatchObject({ code: "asset_object_key_invalid" });
  });

  it("creates a fixed version with pending scan by default", async () => {
    const created: any[] = [];
    const db = {
      projectAsset: { create: async ({ data }: any) => ({ ...data, updatedAt: new Date() }), findFirst: async () => null },
      projectAssetVersion: { create: async ({ data }: any) => { created.push(data); return data; } },
    };
    const result = await createProjectAssetVersion({ projectId: "p", name: "a", kind: "image", version: "2", objectKey: "s3://bucket/key", checksum: `sha256:${"b".repeat(64)}`, mimeType: "image/png", byteSize: 10, createdBy: "u", db });
    expect(result.versions[0]?.scanStatus).toBe("pending");
    expect(created[0]?.version).toBe("2");
  });
});
