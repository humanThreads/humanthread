import { describe, expect, it } from "vitest";

import { getPrototypeVersionForWorker, listProjectDemos } from "./project-prototypes";

describe("project prototypes", () => {
  it("returns demo versions without object keys and normalizes worker checks", async () => {
    const demos = await listProjectDemos({ projectId: "p1", db: {
      projectPrototypeAsset: { findMany: async () => [{
        id: "a".repeat(32), name: "原型", versions: [{
          id: "v".repeat(32), version: "3", entryPath: "index.html", objectKey: "secret", checksum: "sha256:x",
          workerCheck: { expectedVersion: "3", actualVersion: "2", checksumMatch: false, status: "mismatch", evidence: ["check"] },
        }],
      }] },
      projectPrototypeVersion: { findFirst: async () => null },
    } });
    expect(demos[0]!.versions[0]!.workerCheck?.status).toBe("mismatch");
    expect(JSON.stringify(demos)).not.toContain("secret");
  });

  it("worker read requires a fixed version id and rejects latest", async () => {
    await expect(getPrototypeVersionForWorker({ projectId: "p1", assetId: "a".repeat(32), versionId: "latest", db: { projectPrototypeAsset: { findMany: async () => [] }, projectPrototypeVersion: { findFirst: async () => null } } }))
      .rejects.toMatchObject({ code: "prototype_version_invalid" });
  });
});
